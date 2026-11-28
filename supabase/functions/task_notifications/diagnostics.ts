// Read-only provider check. Never return device tokens or API credentials.
export async function inspectPushUser(
  app: string,
  api: string,
  uid: string,
  request: typeof fetch = fetch,
) {
  const res = await request(
    `https://api.onesignal.com/apps/${
      encodeURIComponent(app)
    }/users/by/external_id/${encodeURIComponent(uid)}`,
    {
      headers: {
        Authorization: `Key ${api.trim().replace(/^(?:Key|Basic)\s+/i, "")}`,
      },
      signal: AbortSignal.timeout(15000),
    },
  );
  if (!res.ok) return { provider_status: res.status, identity_found: false };
  const body = await res.json();
  const subscriptions =
    (Array.isArray(body.subscriptions) ? body.subscriptions : []).map((
      s: Record<string, unknown>,
    ) => ({
      type: String(s.type ?? ""),
      device_model: typeof s.device_model === "string" ? s.device_model : null,
      device_os: typeof s.device_os === "string" ? s.device_os : null,
      app_version: typeof s.app_version === "string" ? s.app_version : null,
      sdk: typeof s.sdk === "string" ? s.sdk : null,
      test_type: typeof s.test_type === "number" ? s.test_type : null,
      enabled: s.enabled === true,
      notification_types: typeof s.notification_types === "number"
        ? s.notification_types
        : null,
      has_token: typeof s.token === "string" && s.token.length > 0,
    }));
  return {
    provider_status: res.status,
    identity_found: true,
    last_active: body.properties?.last_active ?? null,
    subscriptions,
  };
}

export async function inspectPushMessage(
  app: string,
  api: string,
  id: string,
  request: typeof fetch = fetch,
) {
  const res = await request(
    `https://api.onesignal.com/notifications/${encodeURIComponent(id)}?app_id=${
      encodeURIComponent(app)
    }`,
    {
      headers: {
        Authorization: `Key ${api.trim().replace(/^(?:Key|Basic)\s+/i, "")}`,
      },
      signal: AbortSignal.timeout(15000),
    },
  );
  if (!res.ok) return { provider_status: res.status };
  const data = await res.json();
  const counts: Record<string, unknown> = {};
  for (
    const key of [
      "successful",
      "failed",
      "errored",
      "remaining",
      "received",
      "completed_at",
      "canceled",
    ]
  ) {
    if (typeof data[key] === "number" || typeof data[key] === "boolean") {
      counts[key] = data[key];
    }
  }
  const errors = JSON.stringify(data.errors ?? {}).toLowerCase();
  const error_flags = [
    "apns",
    "credential",
    "certificate",
    "token",
    "unsubscribed",
    "invalid",
    "auth",
  ].filter((word) => errors.includes(word));
  return { provider_status: res.status, ...counts, error_flags };
}

export function csvFailureDetails(csv: string) {
  const rows: string[][] = [];
  let row: string[] = [], cell = "", quoted = false;
  for (let i = 0; i < csv.length; i++) {
    const c = csv[i];
    if (c === '"') {
      if (quoted && csv[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = !quoted;
    } else if (c === "," && !quoted) {
      row.push(cell);
      cell = "";
    } else if (c === "\n" && !quoted) {
      row.push(cell.replace(/\r$/, ""));
      rows.push(row);
      row = [];
      cell = "";
    } else cell += c;
  }
  if (cell || row.length) {
    row.push(cell.replace(/\r$/, ""));
    rows.push(row);
  }
  const headers = rows.shift() ?? [];
  const indexes = headers.map((h, i) => /failure|error/i.test(h) ? i : -1)
    .filter((i) => i >= 0);
  const failures = rows.flatMap((r) => indexes.map((i) => r[i] ?? "")).filter(
    Boolean,
  ).map((v) => v.replace(/[0-9a-f]{32,}/gi, "[redacted]").slice(0, 500));
  return { columns: headers, failure_messages: [...new Set(failures)] };
}

export async function inspectPushFailure(
  app: string,
  api: string,
  id: string,
  existingUrl?: string,
) {
  let url = existingUrl;
  if (!url) {
    const res = await fetch(
      `https://api.onesignal.com/notifications/${
        encodeURIComponent(id)
      }/export_events?app_id=${encodeURIComponent(app)}`,
      {
        method: "POST",
        headers: {
          Authorization: `Key ${api.trim().replace(/^(?:Key|Basic)\s+/i, "")}`,
        },
        signal: AbortSignal.timeout(15000),
      },
    );
    if (!res.ok) return { provider_status: res.status };
    url = (await res.json()).csv_file_url;
  }
  if (!url) return { error: "No export URL" };
  const parsed = new URL(url);
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname !== "onesignal-data.onesignal.com" ||
    !parsed.pathname.includes(app) || !parsed.pathname.includes(id)
  ) return { error: "Unexpected export location" };
  for (let attempt = 0; attempt < 3; attempt++) {
    const response = await fetch(url, { signal: AbortSignal.timeout(10000) });
    if (response.ok) {
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.length > 1048576) return { error: "Export too large" };
      const stream = new Blob([bytes]).stream();
      const text = await new Response(
        bytes[0] === 31 && bytes[1] === 139
          ? stream.pipeThrough(new DecompressionStream("gzip"))
          : stream,
      ).text();
      return { provider_status: 200, ...csvFailureDetails(text) };
    }
    if (response.status !== 404) return { provider_status: response.status };
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
  return { export_pending: true, export_url: url };
}
