// Only closed vocabularies and measured integers cross the worker boundary.
// Browser messages may contain signed URLs, page text and credentials.
const phases = new Set(["preparation", "human-launch", "reference-launch", "reference-context", "reference-navigation", "reference-snapshot",
  "capture", "capture-launch", "capture-context", "capture-navigation", "capture-readiness", "state-extraction",
  "publication", "proxy-binding", "receipt", "cleanup", "attachment", "verification"]);
const progress = new Set(["awaiting-human", "handoff-confirmed", "opening-debug-settings", "awaiting-debug-enable",
  "awaiting-debug-approval", "attached", "capturing", "candidate-saved", "verifying", "awaiting-fallback-approval", "releasing"]);
const codes = new Set(["interrupted", "timeout", "http_denied", "launch_failed", "operation_failed",
  "account_mismatch", "authentication_not_restored", "account_verification_inconclusive",
  "network_error", "authentication_inconclusive", "publication_failed", "native_handoff_unavailable", "origin_scope_violation", "approval_denied"]);
const operations = new Set(["preflight", "join_proxy", "launch_reference", "create_context", "create_page", "page_goto",
  "verify_route", "inspect_denial", "capture_reference", "launch_chrome", "open_control", "close_reference",
  "close_relay", "release_lease", "worker_start", "worker_response"]);
const network = new Map(Object.entries({
  ERR_CONNECTION_RESET: "connection_reset", ECONNRESET: "connection_reset",
  ERR_CONNECTION_REFUSED: "connection_refused", ECONNREFUSED: "connection_refused",
  ERR_NAME_NOT_RESOLVED: "dns_failed", ENOTFOUND: "dns_failed", EAI_AGAIN: "dns_failed",
  ERR_ADDRESS_UNREACHABLE: "network_unreachable", ERR_INTERNET_DISCONNECTED: "network_unreachable",
  ENETUNREACH: "network_unreachable", EHOSTUNREACH: "network_unreachable",
  ERR_CERT_AUTHORITY_INVALID: "certificate_rejected", ERR_CERT_COMMON_NAME_INVALID: "certificate_rejected",
  ERR_CERT_DATE_INVALID: "certificate_rejected", ERR_CERT_INVALID: "certificate_rejected",
  ERR_SSL_PROTOCOL_ERROR: "tls_failed", ERR_SSL_VERSION_OR_CIPHER_MISMATCH: "tls_failed",
  ERR_PROXY_CONNECTION_FAILED: "proxy_failed", ERR_TUNNEL_CONNECTION_FAILED: "proxy_failed",
  ERR_TIMED_OUT: "operation_timeout", ERR_CONNECTION_TIMED_OUT: "operation_timeout", ETIMEDOUT: "operation_timeout",
}));
const reasons = new Set([...network.values(), "network_error", "browser_closed", "context_destroyed", "http_error",
  "challenge", "cancelled", "deadline_exceeded", "launch_failed", "browser_missing", "snapshot_failed", "unknown",
  "cleanup_failed", "worker_exited", "worker_unavailable", "worker_timeout", "invalid_response", "native_handoff_unavailable"]);
const duration = value => Number.isSafeInteger(value) && value >= 0;

// Historical v1 failures have only phase, code and optionally a 4xx/5xx status.
export function publicFailure(value) {
  if (!phases.has(value?.phase) || !codes.has(value.code)) return null;
  const { phase, code, httpStatus, operation, reason, elapsedMs, timeoutMs, browserCode } = value;
  const out = { phase, code };
  if (operation !== undefined) {
    if (!operations.has(operation) || !reasons.has(reason) || !duration(elapsedMs) || !duration(timeoutMs)) return null;
    Object.assign(out, { operation, reason, elapsedMs, timeoutMs });
    if (network.has(browserCode) && network.get(browserCode) === reason) out.browserCode = browserCode;
  }
  if (httpStatus !== undefined) {
    if (!Number.isInteger(httpStatus) || httpStatus < (operation ? 100 : 400) || httpStatus > 599) return null;
    out.httpStatus = httpStatus;
  }
  return out;
}

export function preparationFailure(error, measurement) {
  const { phase, operation } = measurement;
  const make = (code, reason, browserCode) => publicFailure({ ...measurement, code, reason, browserCode });
  if (error?.name === "AbortError") return make("interrupted", "cancelled");
  if (error?.loginCode === "native_handoff_unavailable") return make("native_handoff_unavailable", "native_handoff_unavailable");
  if (error?.loginCode === "http_denied") return make("http_denied", measurement.httpStatus >= 400 ? "http_error" : "challenge");
  if (error?.loginCode === "deadline") return make("timeout", "deadline_exceeded");
  if (error?.name === "TimeoutError" || error?.message === "authentication snapshot deadline expired") return make("timeout", "operation_timeout");
  if (operation === "preflight" && error?.message?.startsWith?.("Playwright browser not installed:")) return make("launch_failed", "browser_missing");
  if (operation === "join_proxy" || operation === "verify_route") return make("network_error", "proxy_failed");
  const message = typeof error?.message === "string" ? error.message.split(/\n|https?:\/\//, 1)[0] : "";
  const match = message.match(/\bnet::(ERR_[A-Z0-9_]+)\b|\b(ECONNRESET|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|EAI_AGAIN)\b/);
  const token = network.has(error?.code) ? error.code : match?.[1] || match?.[2];
  if (token) {
    const reason = network.get(token) ?? "network_error";
    return make(reason === "operation_timeout" ? "timeout" : "network_error", reason, token);
  }
  if (/execution context was destroyed/i.test(message)) return make("operation_failed", "context_destroyed");
  if (/browser (?:has been |was )?(?:closed|disconnected)|target closed/i.test(message)) return make("operation_failed", "browser_closed");
  if (operation === "launch_reference" || operation === "launch_chrome") return make("launch_failed", "launch_failed");
  return make("operation_failed", phase === "cleanup" ? "cleanup_failed" : operation === "capture_reference" ? "snapshot_failed" : "unknown");
}

function guidance(failure, cleanupIncomplete) {
  if (cleanupIncomplete) return "inspect_ownership";
  if (failure.code === "http_denied") return "check_denial_policy";
  if (failure.reason === "proxy_failed") return "inspect_proxy";
  if (failure.reason === "certificate_rejected" || failure.reason === "tls_failed") return "inspect_tls";
  if (failure.code === "network_error") return "inspect_connectivity";
  if (failure.code === "timeout") return "inspect_deadline";
  if (failure.reason === "browser_closed" || failure.code === "launch_failed") return "inspect_browser";
  return "inspect_operation";
}

export function diagnosticFields(value) {
  const phase = phases.has(value.phase) || progress.has(value.phase) ? { phase: value.phase } : {};
  const failure = publicFailure(value.failure);
  if (!failure) return phase;
  if (!failure.operation) return { ...phase, failure };
  const cleanupFailure = publicFailure(value.cleanupFailure);
  return { phase: failure.phase, failure, ...(cleanupFailure ? { cleanupFailure } : {}),
    ...(typeof value.humanLoginStarted === "boolean" ? { humanLoginStarted: value.humanLoginStarted } : {}),
    nextAction: guidance(failure, value.cleanupComplete !== true) };
}

export function startupDiagnostic(value, attempt) {
  if (typeof attempt !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(attempt) ||
      value?.attempt !== attempt || !["capture-failed", "recovery-required"].includes(value.status)) return null;
  const fields = diagnosticFields(value);
  if (!fields.failure?.operation || (fields.cleanupFailure && value.cleanupComplete === true)) return null;
  const result = { attempt, status: value.status, ...fields };
  for (const key of ["cleanupComplete", "statePublished", "captureConsumed"]) {
    if (typeof value[key] === "boolean") result[key] = value[key];
  }
  return result;
}

const advice = {
  inspect_ownership: "Check attempt ownership and cleanup before proceeding.",
  check_denial_policy: "Stop and check the browser denial policy.",
  inspect_proxy: "Check the configured proxy route.",
  inspect_tls: "Check certificate validity and system trust.",
  inspect_connectivity: "Check DNS and connectivity on the configured route.",
  inspect_deadline: "Check page responsiveness and the preparation deadline.",
  inspect_browser: "Check browser installation and process lifetime.",
  inspect_operation: "Inspect the indicated operation; no automatic retry.",
};
export function describeStartup(result) {
  const f = result.failure;
  const cause = f.reason === "unknown" ? "cause unknown" : f.reason.replaceAll("_", " ").replace(/\b(dns|tls|http)\b/g, s => s.toUpperCase());
  const human = result.humanLoginStarted === false ? "The login window did not open. " : "";
  return `Login preparation failed at ${f.phase}/${f.operation}: ${cause} after ${f.elapsedMs} ms. ${human}` +
    `${advice[result.nextAction]} ${JSON.stringify(result)}`;
}
