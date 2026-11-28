import {
  approvalIsPending,
  providerOutcome,
  pushPayload,
  recipientAllowed,
} from "./delivery.ts";
import {
  inspectPushFailure,
  inspectPushMessage,
  inspectPushUser,
} from "./diagnostics.ts";
import { retryDelayMs } from "./retry.ts";
import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
// Any authenticated, authorized app user may wake the durable delivery queue.
// The database scheduler uses its Vault secret to retry without app use.
const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-task-secret",
};
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const url = Deno.env.get("SUPABASE_URL")!;
  const key = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const db = createClient(url, key);
  const suppliedSecret = req.headers.get("x-task-secret");
  let isCron = false;
  if (suppliedSecret) {
    const { data } = await db.rpc("validate_task_scheduler_secret", {
      p_secret: suppliedSecret,
    });
    isCron = data === true;
  }
  let canDiagnose = isCron;
  if (!isCron) {
    const token = req.headers.get("Authorization")?.replace(/^Bearer /i, "") ??
      "";
    const { data: { user } } = await db.auth.getUser(token);
    if (!user) {
      return new Response("Unauthorized", { status: 401, headers: cors });
    }
    const { data: profile } = await db.from("users").select(
      "is_authorized,role",
    ).eq(
      "uid",
      user.id,
    ).single();
    if (!profile?.is_authorized) {
      return new Response("Forbidden", { status: 403, headers: cors });
    }
    canDiagnose = ["admin", "owner"].includes(profile.role);
  }
  const api = Deno.env.get("ONESIGNAL_API_KEY")?.trim().replace(
    /^(?:Key|Basic)\s+/i,
    "",
  );
  const app = Deno.env.get("ONESIGNAL_APP_ID");
  if (!api || !app) {
    return new Response("Push configuration missing", {
      status: 503,
      headers: cors,
    });
  }
  const input = await req.json().catch(() => ({}));
  if (
    input.action === "delivery_status" || input.action === "delivery_failure"
  ) {
    if (
      !canDiagnose ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        input.notification_id ?? "",
      )
    ) return new Response("Forbidden", { status: 403, headers: cors });
    const { data: queued } = await db.from("task_notification_queue").select(
      "provider_notification_id",
    ).eq("id", input.notification_id).maybeSingle();
    if (!queued?.provider_notification_id) {
      return Response.json({ accepted: false }, { headers: cors });
    }
    if (input.action === "delivery_failure") {
      return Response.json(
        await inspectPushFailure(
          app,
          api,
          queued.provider_notification_id,
          input.export_url,
        ),
        { headers: { ...cors, "Cache-Control": "no-store" } },
      );
    }
    return Response.json(
      await inspectPushMessage(app, api, queued.provider_notification_id),
      { headers: { ...cors, "Cache-Control": "no-store" } },
    );
  }
  if (input.action === "diagnose") {
    if (!canDiagnose) {
      return new Response("Forbidden", { status: 403, headers: cors });
    }
    if (
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        input.recipient ?? "",
      )
    ) return new Response("Invalid recipient", { status: 400, headers: cors });
    return Response.json({
      app_matches_client: app === "038a16aa-124d-447f-8179-c36156e66d9d",
      ...await inspectPushUser(app, api, input.recipient),
    }, { headers: { ...cors, "Cache-Control": "no-store" } });
  }
  if (
    input.notification_id &&
    (!canDiagnose ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        input.notification_id,
      ))
  ) {
    return new Response("Forbidden", { status: 403, headers: cors });
  }
  let query = db.from("task_notification_queue").select("*").is(
    "delivered_at",
    null,
  )
    .lte("next_attempt_at", new Date().toISOString())
    .gte("created_at", new Date(Date.now() - 7 * 86400000).toISOString()).order(
      "created_at",
    ).limit(50);
  if (input.notification_id) query = query.eq("id", input.notification_id);
  const { data: rows, error } = await query;
  if (error) {
    return new Response("Queue unavailable", { status: 500, headers: cors });
  }
  let sent = 0;
  for (const row of rows ?? []) {
    try {
      const { data: recipient, error: recipientError } = await db.from("users")
        .select("is_authorized,role")
        .eq("uid", row.recipient).single();
      if (recipientError) continue;
      if (!recipientAllowed(recipient, Boolean(row.ledger_table))) {
        await db.from("task_notification_queue").update({
          delivered_at: new Date().toISOString(),
          last_error: "recipient_not_authorized",
        }).eq("id", row.id);
        continue;
      }
      if (row.ledger_table) {
        if (!["main_ledger", "petty_cash_ledger"].includes(row.ledger_table)) {
          continue;
        }
        const { data: entry, error: entryError } = await db.from(
          row.ledger_table,
        ).select("transaction_status,approved_by").eq("id", row.ledger_entry_id)
          .maybeSingle();
        if (entryError) continue;
        if (!approvalIsPending(entry)) {
          await db.from("task_notification_queue").update({
            delivered_at: new Date().toISOString(),
            last_error: "approval_no_longer_pending",
          }).eq("id", row.id);
          continue;
        }
      }
      const retryAt = new Date(
        Date.now() +
          retryDelayMs(row.attempts),
      ).toISOString();
      const { data: claimed, error: claimError } = await db.from(
        "task_notification_queue",
      ).update({
        attempts: row.attempts + 1,
        next_attempt_at: retryAt,
      }).eq("id", row.id).eq("attempts", row.attempts).is("delivered_at", null)
        .lte("next_attempt_at", new Date().toISOString()).select("id")
        .maybeSingle();
      if (claimError || !claimed) continue;
      const res = await fetch("https://api.onesignal.com/notifications", {
        method: "POST",
        headers: {
          Authorization: `Key ${api}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(pushPayload(app, row)),
        signal: AbortSignal.timeout(15000),
      });
      const response = await res.json().catch(() => ({}));
      const outcome = providerOutcome(res.status, response);
      if (outcome.id) {
        await db.from("task_notification_queue").update({
          delivered_at: new Date().toISOString(),
          provider_notification_id: outcome.id,
          last_error: null,
        }).eq("id", row.id);
        sent++;
      } else {
        await db.from("task_notification_queue").update({
          last_error: outcome.error,
        }).eq("id", row.id);
      }
    } catch {
      await db.from("task_notification_queue").update({
        last_error: "delivery_network_error",
      }).eq("id", row.id);
    }
  }
  return Response.json({ sent }, { headers: cors });
});
