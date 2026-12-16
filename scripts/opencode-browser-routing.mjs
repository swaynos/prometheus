// Pure routing policy. Inputs are established by the owning runtime, never by
// page content or model-supplied approval/session booleans. This module neither
// grants permission nor launches browsers.
import { validateBrowserConfig } from "./opencode-browser-runtime.mjs";
import { getBrowserProfile } from "./browser-profiles.mjs";
import { fallbackScopeMatches } from "./opencode-browser-scope.mjs";
export { fallbackScopeMatches } from "./opencode-browser-scope.mjs";

const TASK_ROLES = ["task", "authenticated-task", "authenticated-task-fallback"];
export function routeBrowser({
  authentication = null, fallback = null, anonymous = false, loginRequested = false,
  authenticationRequired = false, restoration = null, restorationRole = null, blocker = null, renewed = false,
} = {}) {
  const fallbackActive = authentication && fallbackScopeMatches(authentication, fallback);
  const role = anonymous || !authentication ? "task"
    : fallbackActive ? "authenticated-task-fallback" : "authenticated-task";
  if (blocker) return { role, reason: blocker, nextAction: "stop" };
  if (loginRequested) return { role: "login", reason: "explicit-login", nextAction: "login" };
  if (anonymous) return { role: "task", reason: "explicit-anonymous", nextAction: "continue" };
  if (!authentication) {
    return authenticationRequired
      ? { role: "login", reason: "authentication-required", nextAction: "login" }
      : { role: "task", reason: "anonymous-task", nextAction: "continue" };
  }
  // A grant selects a new browser. A verdict from the previous browser cannot
  // establish that restoration in the newly selected browser failed too.
  if (restorationRole !== null && restorationRole !== role) restoration = null;
  if (restoration === "unauthenticated") {
    if (fallbackActive) return renewed
      ? { role, reason: "fresh-authentication-restoration-failed", nextAction: "stop" }
      : { role: "login", reason: "authentication-renewal-required", nextAction: "login" };
    return { role, reason: "authentication-restoration-failed", nextAction: "request-fallback" };
  }
  if (restoration === "inconclusive") {
    return { role, reason: "authentication-inconclusive", nextAction: "verify-authentication" };
  }
  return { role, reason: fallbackActive ? "fallback-reused"
    : restoration === "authenticated" ? "authentication-restored" : "saved-authentication", nextAction: "continue" };
}

export function taskRoleConfig(config, role) {
  if (!TASK_ROLES.includes(role)) throw new Error(`unsupported task browser role: ${role}`);
  const selected = validateBrowserConfig(config);
  if (selected.profile) {
    const profile = getBrowserProfile(selected.profile);
    if (profile.engine !== "chromium" || profile.channel === "msedge") {
      throw new Error("managed task roles require a Chromium-compatible profile");
    }
  }
  const { executionMode, cdpOptions, channel, ...shared } = selected;
  return validateBrowserConfig({
    ...shared, channel: role === "authenticated-task-fallback" ? "chrome" : "chromium",
  });
}

// Unlike advisory health, this verdict may route browser restoration. Transport
// failures and absent selectors never count as positive logged-out evidence.
export function classifyRestoration({ live, health, approvedOrigins = [] } = {}) {
  const inconclusive = reason => ({ state: "inconclusive", reason });
  if (!live?.url || !health) return inconclusive("reference-or-observation-missing");
  let reference, observed;
  try { reference = new URL(health.checkUrl); observed = new URL(live.url); }
  catch { return inconclusive("reference-or-observation-invalid"); }
  const allowed = approvedOrigins.length ? approvedOrigins : [reference.origin];
  if (!["http:", "https:"].includes(observed.protocol) || observed.origin !== live.origin ||
      !allowed.includes(observed.origin)) return inconclusive("off-approved-origin");
  if (!Number.isInteger(live.httpStatus) || live.httpStatus < 200 || live.httpStatus >= 400) {
    return inconclusive("http-outcome-unavailable-or-failed");
  }
  const signals = health.signals || {};
  const matched = (actual = [], captured = []) => actual.some(value => captured.includes(value));
  const positive = matched(live.matchedHealthySelectors, signals.healthySelectors) ||
    matched(live.authenticationComponents, signals.healthyComponents);
  const negative = matched(live.matchedUnhealthySelectors, signals.unhealthySelectors) ||
    matched(live.authenticationComponents, signals.unhealthyComponents) ||
    Boolean(live.hasAuthForm && health.before?.hasAuthForm && !health.after?.hasAuthForm);
  if (positive && negative) return inconclusive("conflicting-authentication-evidence");
  if (positive) return { state: "authenticated", reason: "logged-in-reference-matched" };
  if (negative) return { state: "unauthenticated", reason: "logged-out-reference-matched" };
  return inconclusive("no-distinguishing-reference-matched");
}
