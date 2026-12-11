import { Schema } from "effect";

const grant = Schema.Struct({
  device_code: Schema.NonEmptyString, user_code: Schema.NonEmptyString, verification_uri: Schema.String,
  expires_in: Schema.Int, interval: Schema.Int,
});
const exchange = Schema.Struct({
  access_token: Schema.optionalKey(Schema.String), expires_in: Schema.optionalKey(Schema.Unknown), error: Schema.optionalKey(Schema.String),
});

/** A dedicated, device-enabled GitHub App registered with Metadata read only. Never reuse connector OAuth credentials. */
export function setupApp() {
  const id = process.env.GITHUB_SETUP_APP_CLIENT_ID;
  const secret = process.env.GITHUB_SETUP_APP_CLIENT_SECRET;
  return id && /^Iv[A-Za-z0-9.]+$/.test(id) && secret ? { id, secret } : null;
}

async function device(path: string, fields: Record<string, string>) {
  const response = await fetch(`https://github.com/login/${path}`, {
    method: "POST", headers: { accept: "application/json" }, body: new URLSearchParams(fields),
    redirect: "error", signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) throw new Error("GitHub device authorization failed.");
  return response.json();
}

export async function startDevice(id: string) {
  const startedAt = Date.now();
  const value = Schema.decodeUnknownSync(grant)(await device("device/code", { client_id: id, scope: "offline_access" }));
  if (value.verification_uri !== "https://github.com/login/device" || !/^[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(value.user_code) ||
      !/^[A-Za-z0-9_-]{1,128}$/.test(value.device_code) || value.interval < 1 || value.interval > 900 ||
      value.expires_in < 1 || value.expires_in > 900) throw new Error("Invalid GitHub device response.");
  return { deviceCode: value.device_code, userCode: value.user_code, verificationUrl: value.verification_uri,
    intervalMs: value.interval * 1000, expiresAt: startedAt + value.expires_in * 1000 };
}

export async function pollDevice(id: string, code: string) {
  const value = Schema.decodeUnknownSync(exchange)(await device("oauth/access_token", {
    client_id: id, device_code: code, grant_type: "urn:ietf:params:oauth:grant-type:device_code",
  }));
  if (value.access_token?.startsWith("ghu_")) return {
    status: "approved" as const, token: value.access_token,
    expiring: typeof value.expires_in === "number" && Number.isSafeInteger(value.expires_in) && value.expires_in > 0 && value.expires_in <= 28800,
  };
  if (value.error === "authorization_pending" || value.error === "slow_down") return { status: "pending" as const, slow: value.error === "slow_down" };
  return { status: "refused" as const };
}

/** Delete exactly the exchanged token. Deleting the app authorization would affect other tokens. */
export async function retireProofToken(app: { id: string; secret: string }, token: string) {
  for (let attempt = 0; attempt < 3; attempt++) {
    let delay = 200 * (2 ** attempt);
    try {
      const response = await fetch(`https://api.github.com/applications/${app.id}/token`, {
        method: "DELETE", headers: { authorization: `Basic ${btoa(`${app.id}:${app.secret}`)}`, "content-type": "application/json" },
        body: JSON.stringify({ access_token: token }), redirect: "error", signal: AbortSignal.timeout(5000),
      });
      if (response.status === 204) return true;
      const retryAfter = response.headers.get("retry-after");
      if (response.status < 500 && response.status !== 408 && response.status !== 429 && !(response.status === 403 && retryAfter)) return false;
      if (retryAfter !== null) {
        const seconds = Number(retryAfter);
        const after = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - Date.now();
        if (!Number.isFinite(after) || after > 2000) return false;
        delay = Math.max(delay, after);
      }
    } catch { /* A lost response may have followed a successful deletion. Only a confirmed deletion permits recording. */ }
    if (attempt < 2) await new Promise(resolve => setTimeout(resolve, delay));
  }
  return false;
}
