import {
  approvalIsPending,
  providerOutcome,
  pushPayload,
  recipientAllowed,
} from "./delivery.ts";
import { inspectPushUser } from "./diagnostics.ts";
Deno.test("Financial alerts use explicit identity and retain the pending-approval route", () => {
  const p = pushPayload("app", {
    id: "event",
    recipient: "owner",
    title: "Expense",
    message: "Pending",
    route: "petty_cash_pending_approvals",
    ledger_table: "petty_cash_ledger",
    ledger_entry_id: "entry",
  });
  if (
    p.include_aliases.external_id[0] !== "owner" ||
    p.target_channel !== "push" || p.idempotency_key !== "event" ||
    p.data.route !== "petty_cash_pending_approvals" || "included_segments" in p
  ) throw new Error("Incorrect targeting");
});
Deno.test("Acceptance requires a provider ID and failures are recorded without sensitive data", () => {
  if (providerOutcome(200, { id: "accepted" }).id !== "accepted") {
    throw new Error("Expected acceptance");
  }
  if (
    providerOutcome(200, {
      errors: ["All included players are not subscribed"],
    }).error !== "no_subscribed_device"
  ) throw new Error("Zero deliveries incorrectly accepted");
  if (
    providerOutcome(401, { errors: ["private details"] }).error !==
      "provider_auth_failed"
  ) throw new Error("Auth failure not recorded");
  if (providerOutcome(429, {}).error !== "provider_rate_limited") {
    throw new Error("Rate limit not recorded");
  }
});
Deno.test("Resolved approvals and revoked recipient roles cannot receive expense messages", () => {
  if (
    !approvalIsPending({ transaction_status: "pending", approved_by: null }) ||
    approvalIsPending(null) ||
    approvalIsPending({ transaction_status: "approved" }) ||
    approvalIsPending({ transaction_status: "pending", approved_by: "Owner" })
  ) throw new Error("Incorrect approval eligibility");
  if (
    !recipientAllowed({ is_authorized: true, role: "owner" }, true) ||
    recipientAllowed({ is_authorized: true, role: "user" }, true) ||
    recipientAllowed({ is_authorized: false, role: "admin" }, true)
  ) throw new Error("Incorrect authorization");
});
Deno.test("Read-only diagnostics redact all tokens and never send a notification", async () => {
  const response = await inspectPushUser(
    "app",
    "test-key",
    "owner",
    async (input, init) => {
      if (
        !String(input).includes("/users/by/external_id/") ||
        init?.method === "POST"
      ) throw new Error("Diagnostic attempted delivery");
      return Response.json({
        subscriptions: [{
          type: "iOSPush",
          enabled: true,
          token: "secret-device-token",
          id: "private-device-id",
        }],
      });
    },
  );
  const text = JSON.stringify(response);
  if (
    text.includes("secret-device-token") ||
    text.includes("private-device-id") || !text.includes("has_token")
  ) throw new Error("Sensitive diagnostic output");
});

Deno.test('Failure export parsing preserves quoted reasons and excludes device columns',async()=>{
 const {csvFailureDetails}=await import('./diagnostics.ts');
 const result=csvFailureDetails('Subscription ID,Failure message,Device token\nprivate-id,"APNs error, certificate invalid",1234567890abcdef1234567890abcdef\n');
 if(result.failure_messages[0]!=='APNs error, certificate invalid'||JSON.stringify(result.failure_messages).includes('private-id'))throw new Error('Incorrect failure parsing');
});
