export type DeliveryRow = {
  id: string;
  recipient: string;
  title: string;
  message: string;
  route?: string | null;
  reminder_id?: string | null;
  job_seq?: number | null;
  ledger_table?: string | null;
  ledger_entry_id?: string | null;
};
export function pushPayload(app: string, row: DeliveryRow) {
  return {
    app_id: app,
    target_channel: "push",
    include_aliases: { external_id: [row.recipient] },
    headings: { en: row.title },
    contents: { en: row.message },
    idempotency_key: row.id,
    data: {
      route: row.route ??
        (row.reminder_id ? "work_reminder" : "maintenance_task"),
      reminder_id: row.reminder_id,
      job_seq: row.job_seq,
      table: row.ledger_table,
      entry_id: row.ledger_entry_id,
    },
    ios_sound: "default",
  };
}
export function providerOutcome(
  status: number,
  body: Record<string, unknown>,
): { id?: string; error?: string } {
  if (
    status >= 200 && status < 300 && typeof body.id === "string" &&
    body.id.length > 0
  ) return { id: body.id };
  if (status === 401 || status === 403) {
    return { error: "provider_auth_failed" };
  }
  if (status === 429) return { error: "provider_rate_limited" };
  if (status >= 500) return { error: "provider_unavailable" };
  const text = JSON.stringify(body).toLowerCase();
  if (
    text.includes("not subscribed") || text.includes("invalid_aliases") ||
    text.includes("no subscribed")
  ) return { error: "no_subscribed_device" };
  return { error: `provider_rejected_${status}` };
}
export function approvalIsPending(
  entry: { transaction_status?: unknown; approved_by?: unknown } | null,
): boolean {
  return entry !== null && entry.transaction_status === "pending" &&
    entry.approved_by == null;
}
export function recipientAllowed(
  user: { is_authorized?: unknown; role?: unknown } | null,
  financial: boolean,
): boolean {
  return user?.is_authorized === true &&
    (!financial || user.role === "admin" || user.role === "owner");
}
