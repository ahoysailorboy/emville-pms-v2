import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { createClient } from "npm:@supabase/supabase-js@2";
// Compatibility endpoint for existing database hooks. The queue reads the real
// ledger row instead of trusting financial values supplied in an HTTP payload.
Deno.serve(async (req) => {
  const expected = Deno.env.get("ACCOUNTS_HOOK_SECRET");
  if (!expected || req.headers.get("x-hook-secret") !== expected) {
    return new Response("Unauthorized", { status: 401 });
  }
  if (req.method !== "POST") {
    return new Response("Method not allowed", { status: 405 });
  }
  const body = await req.json().catch(() => null);
  if (!body) return new Response("Invalid JSON", { status: 400 });
  if (body.type !== "INSERT") return Response.json({ skipped: true });
  if (
    !["main_ledger", "petty_cash_ledger"].includes(body.table) ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
      body.record?.id ?? "",
    )
  ) return new Response("Invalid ledger entry", { status: 400 });
  const db = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );
  const { data, error } = await db.rpc("enqueue_account_approval", {
    p_table: body.table,
    p_id: body.record.id,
  });
  if (error) {
    return Response.json({ error: "Unable to queue approval notification" }, {
      status: 500,
    });
  }
  return Response.json({ queued: data });
});
