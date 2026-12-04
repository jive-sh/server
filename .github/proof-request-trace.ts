const requestId = "5430d85b8813c20b";
const deployments = [
  "https://adventurous-viper-740.convex.cloud",
  "https://fiery-rat-314.convex.cloud",
];
const token = process.env.CONVEX_TEAM_ACCESS_TOKEN?.trim();

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function identifier(value: unknown) {
  return typeof value === "string" && value.length <= 160 && /^[\w./:-]+$/.test(value) ? value : undefined;
}
function diagnostic(error: unknown) {
  if (error == null) return;
  const message = typeof error === "string" ? error : object(error) && typeof error.message === "string" ? error.message : "";
  const kind = message.match(/\b(?:ArgumentValidationError|ReturnValidationError|TypeError|ReferenceError|SyntaxError|ConvexError|AuthenticationError|PermissionDenied|InvalidAuthHeader)\b/)?.[0]
    ?? (/Could not find (?:public |internal )?function/i.test(message) ? "FunctionNotFound" : undefined)
    ?? (/unexpected field|not in the validator/i.test(message) ? "ArgumentValidationError" : undefined)
    ?? (/timed out|deadline exceeded/i.test(message) ? "Timeout" : undefined)
    ?? "UnclassifiedError";
  const field = message.match(/(?:^|\n)\s*Path:\s*(\.[A-Za-z][A-Za-z0-9_.\[\]]{0,96})\s*(?:\r?\n|$)/)?.[1]
    ?? message.match(/(?:Object contains extra field|Missing required field|missing required field)\s+["']([A-Za-z][A-Za-z0-9_]{0,64})["']/)?.[1];
  const missingFunction = kind === "FunctionNotFound"
    ? message.match(/(?:Could not find (?:public |internal )?function)\s+["']([\w./-]+:[\w.-]+)["']/i)?.[1]
    : undefined;
  const stack = message.split("\n").filter(line => /^\s*at\s/.test(line)).flatMap(line => {
    const frame = line.match(/(?:^|[\s(/])([A-Za-z_][\w./-]{0,160}\.(?:ts|js|mjs|tsx)):(\d{1,7}):(\d{1,5})\b/);
    return frame ? [frame[1] + ":" + frame[2] + ":" + frame[3]] : [];
  });
  return { class: kind, field, missingFunction, sourceLines: [...new Set(stack)].slice(0, 10) };
}

if (!token) {
  console.error("TRACE_STOP=hosted team credential unavailable");
  process.exitCode = 1;
} else {
  for (const deployment of deployments) {
    try {
      const request = await fetch(deployment + "/api/stream_function_logs?cursor=0", {
        method: "GET", redirect: "error", signal: AbortSignal.timeout(20_000),
        headers: { Authorization: "Convex " + token },
      });
      if (!request.ok) {
        await request.body?.cancel();
        console.log("PROOF_TRACE=" + JSON.stringify({ deployment, requestId, httpStatus: request.status }));
        continue;
      }
      const response: unknown = await request.json();
      if (!object(response) || !Array.isArray(response.entries)) {
        console.log("PROOF_TRACE=" + JSON.stringify({ deployment, requestId, httpStatus: request.status, result: "unexpected log envelope" }));
        continue;
      }
      const exact = response.entries.filter(entry => object(entry) && entry.requestId === requestId).map(entry => ({
        identifier: identifier(entry.identifier), componentPath: identifier(entry.componentPath),
        diagnostic: diagnostic(entry.error),
      }));
      console.log("PROOF_TRACE=" + JSON.stringify({ deployment, requestId, httpStatus: request.status, matches: exact }));
    } catch {
      console.log("PROOF_TRACE=" + JSON.stringify({ deployment, requestId, result: "stream unavailable" }));
    }
  }
}
