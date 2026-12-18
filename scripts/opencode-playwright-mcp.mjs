#!/usr/bin/env node
// Managed Playwright MCP stdio server exposing browser_* tools over JSON-RPC.
// Restores approved origin login state privately; never exposes state values.

import { createInterface } from "node:readline";
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, writeFile, open, realpath } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import path from "node:path";
import { loadStateForOrigin, listStates } from "./opencode-browser-state.mjs";
import { routeBrowser, taskRoleConfig, classifyRestoration, fallbackScopeMatches } from "./opencode-browser-routing.mjs";
import { evaluatePageHealth } from "./opencode-browser-health.mjs";
import { browserConfigFromEnv, browserLaunchOptions, browserRuntimeInfo, bundledBrowserInstall, createTaskContext, hydrateBrowserState } from "./opencode-browser-runtime.mjs";
import { assertCanRotateSession, getSessionAuthRecords, rotateSession, sanitizePoolProxyError, verifyTaskSessionOwner } from "./opencode-browser-sessions.mjs";
import { enterTaskDisplay } from "./opencode-browser-service.mjs";
import { humanClick, humanType, applyNavigationDelay } from "./opencode-browser-humanize.mjs";
import { inspectCaptchaCandidate, inspectCaptchaLifecycle } from "./opencode-browser-challenge.mjs";
import { CAPTCHA_TYPES, createCaptchaTask } from "./opencode-browser-2captcha.mjs";
import { reserveBudget, settleBudget } from "./opencode-browser-budget.mjs";

const SOURCE_CONFIG = browserConfigFromEnv();
const MANAGED_ROUTING = SOURCE_CONFIG.routing === "managed" || process.env.PROMETHEUS_BROWSER_MANAGED === "1";
const NATIVE_SESSION_ID = process.env.PROMETHEUS_BROWSER_NATIVE_SESSION_ID || null;
const NATIVE_CAPABILITY = process.env.PROMETHEUS_BROWSER_NATIVE_CAPABILITY || null;
let TASK_CONFIG = MANAGED_ROUTING ? taskRoleConfig(SOURCE_CONFIG, "task") : SOURCE_CONFIG;
await enterTaskDisplay(TASK_CONFIG);

const CONFIG_DIR = process.env.PROMETHEUS_CONFIG_DIR || "";
const DEFAULT_TIMEOUT = Number(process.env.PROMETHEUS_BROWSER_TIMEOUT_MS || 30000);
const configuredTransportTimeout = Number(process.env.PROMETHEUS_BROWSER_TRANSPORT_TIMEOUT_MS || 30000);
const TRANSPORT_TIMEOUT_MS = Number.isFinite(configuredTransportTimeout) && configuredTransportTimeout > 0 ? configuredTransportTimeout : 30000;
const TRANSPORT_SAFE_WAIT_MS = Math.max(1, Math.floor(TRANSPORT_TIMEOUT_MS * 0.8));
const configuredMaxWait = Number(process.env.PROMETHEUS_BROWSER_MAX_WAIT_MS || Math.min(DEFAULT_TIMEOUT, TRANSPORT_SAFE_WAIT_MS));
const requestedMaxWait = Number.isFinite(configuredMaxWait) && configuredMaxWait > 0 ? configuredMaxWait : Math.min(DEFAULT_TIMEOUT, TRANSPORT_SAFE_WAIT_MS);
const MAX_WAIT_MS = Math.min(requestedMaxWait, DEFAULT_TIMEOUT, TRANSPORT_SAFE_WAIT_MS);
const MAX_DOWNLOAD_BYTES = Number(process.env.PROMETHEUS_BROWSER_MAX_DOWNLOAD_BYTES || 50 * 1024 * 1024);
const configuredMaxUpload = Number(process.env.PROMETHEUS_BROWSER_MAX_UPLOAD_BYTES || 20 * 1024 * 1024);
const MAX_UPLOAD_BYTES = Number.isSafeInteger(configuredMaxUpload) && configuredMaxUpload > 0 ? configuredMaxUpload : 20 * 1024 * 1024;
const configuredMaxMediaPixels = Number(process.env.PROMETHEUS_BROWSER_MAX_MEDIA_PIXELS || 16 * 1024 * 1024);
const MAX_MEDIA_PIXELS = Number.isFinite(configuredMaxMediaPixels) && configuredMaxMediaPixels > 0 ? Math.floor(configuredMaxMediaPixels) : 16 * 1024 * 1024;
const configuredDenialTtl = Number(process.env.PROMETHEUS_BROWSER_DENIAL_TTL_MS || 15 * 60 * 1000);
const DENIAL_TTL_MS = Number.isFinite(configuredDenialTtl) && configuredDenialTtl > 0 ? Math.floor(configuredDenialTtl) : 15 * 60 * 1000;
const STATE_NAMES = (process.env.PROMETHEUS_BROWSER_STATES || "").split(",").map((s) => s.trim()).filter(Boolean);

const SERVER_INFO = { name: "prometheus-browser", version: "1.1.0" };
const PROTOCOL_VERSION = "2024-11-05";
const SESSION_CONFIG = { humanize: Boolean(TASK_CONFIG.humanize) };
const resolveHumanize = (toolArg) => typeof toolArg === "boolean" ? toolArg : Boolean(SESSION_CONFIG.humanize);

const WAIT_UNTIL_ENUM = ["commit", "domcontentloaded", "load", "networkidle"];
const toolDef = (name, description, properties = {}, required) => ({
  name, description, inputSchema: { type: "object", properties, ...(required ? { required } : {}) },
});

const TOOLS = [
  toolDef("browser_navigate", "Navigate to a URL. Optionally select a load event and wait for a visible readiness selector without fixed sleeps.", { url: { type: "string" }, wait_until: { type: "string", enum: WAIT_UNTIL_ENUM }, ready_selector: { type: "string" }, timeout: { type: "number", description: "Total navigation/readiness budget in seconds, bounded by the transport budget." }, humanize: { type: "boolean", description: "Simulate human behavior (2-4s settle delay post-navigation)." } }, ["url"]),
  toolDef("browser_status", "Return non-secret browser runtime and page health metadata."),
  toolDef("browser_login", "Native-only protected login. Start ordinary dedicated Chrome after explicit human authorization. After the human replies done, complete coordinates native Chrome approval and verified restoration. Status inspects the same operation without repeating it.", {
    action: { type: "string", enum: ["start", "complete", "status", "cancel", "preserve"] },
    name: { type: "string" }, url: { type: "string" },
    origins: { type: "array", items: { type: "string" } },
    proxy_session: { type: "string" }, session_storage: { type: "boolean" },
  }, ["action", "name"]),
  toolDef("browser_session_health", "Quickly check whether a saved login session is healthy using captured pre/post-login DOM structure and differential selectors.", { origin: { type: "string", description: "Approved origin to check (defaults to active page origin or sole hydrated/saved origin)." }, navigate_to_check_url: { type: "boolean", description: "Navigate to the captured post-login checkUrl before evaluating (default false)." }, include_snapshots: { type: "boolean", description: "Include captured before/after structural DOM snapshots (default true)." }, timeout: { type: "number", description: "Navigation/check budget in seconds when navigate_to_check_url is true." } }),
  toolDef("browser_takeover", "Pause agent access to an existing explicitly headed managed task for user control; requires prior user consent.", { user_requested: { type: "boolean" } }, ["user_requested"]),
  toolDef("browser_handback", "Resume after the user explicitly confirms handback; inspect the page before further actions.", { user_confirmed: { type: "boolean" } }, ["user_confirmed"]),
  toolDef("browser_challenge_inspect", "Inspect a standalone Turnstile/reCAPTCHA v2 widget or operator-configured CAPTCHA adapter. Never solves or retries; access-denied pages remain unsupported."),
  toolDef("browser_challenge_solve", "Explicitly authorize one paid CAPTCHA solve under the configured origin, site adapter, proxy-disclosure and durable budget policy; never called by navigation.", { authorize_paid: { type: "boolean" }, max_cost_usd: { type: "number", exclusiveMinimum: 0 }, max_tasks: { type: "integer", minimum: 1 } }, ["authorize_paid", "max_cost_usd", "max_tasks"]),
  toolDef("browser_navigate_back", "Go back in history."),
  toolDef("browser_forward", "Go forward in history."),
  toolDef("browser_reload", "Reload the current page after allowing in-flight network requests to settle.", { wait_until: { type: "string", enum: WAIT_UNTIL_ENUM }, timeout: { type: "number", description: "Total reload budget in seconds, bounded by the transport budget." } }),
  toolDef("browser_snapshot", "Readable text of the current page or frame.", { max_chars: { type: "number" }, frame: { type: "string" } }),
  toolDef("browser_markdown", "Current page rendered as terse Markdown-ish text.", { max_chars: { type: "number" } }),
  toolDef("browser_interactive_elements", "List clickable/typeable elements with document-scoped refs.", { limit: { type: "number" }, frame: { type: "string" } }),
  toolDef("browser_frames", "List frames in the active page with opaque IDs."),
  toolDef("browser_links", "List anchor links as {text, href}.", { limit: { type: "number" } }),
  toolDef("browser_click", "Click once, optionally observing a fresh expected outcome.", { ref: { type: "string" }, selector: { type: "string" }, frame: { type: "string" }, humanize: { type: "boolean" }, expect: { type: "object" }, timeout: { type: "number" } }),
  toolDef("browser_fill", "Set the value of an input by ref or selector.", { ref: { type: "string" }, selector: { type: "string" }, value: { type: "string" } }, ["value"]),
  toolDef("browser_type", "Type text into an input (appends). Optional fixed delay_ms supports interfaces that need spaced keyboard events; default 0.", { ref: { type: "string" }, selector: { type: "string" }, text: { type: "string" }, delay_ms: { type: "number", minimum: 0, maximum: 1000 }, humanize: { type: "boolean", description: "Simulate human typing jitter (50-150ms per character)." } }, ["text"]),
  toolDef("browser_fill_form", "Fill multiple fields, optionally submit.", { fields: { type: "array", items: {} }, submit_ref: { type: "string" }, submit_selector: { type: "string" } }, ["fields"]),
  toolDef("browser_select_option", "Select an option in a <select>.", { selector: { type: "string" }, value: { type: "string" } }, ["selector", "value"]),
  toolDef("browser_press_key", "Dispatch a keyboard key.", { key: { type: "string" }, selector: { type: "string" } }, ["key"]),
  toolDef("browser_get_attribute", "Read an attribute of an element.", { ref: { type: "string" }, selector: { type: "string" }, attribute: { type: "string" } }, ["attribute"]),
  toolDef("browser_count", "Count elements matching a selector.", { selector: { type: "string" } }, ["selector"]),
  toolDef("browser_search", "Find substring matches in visible page text.", { query: { type: "string" }, limit: { type: "number" } }, ["query"]),
  toolDef("browser_extract", "Extract fields or bounded repeated records.", { schema: { type: "object" }, root: { type: "string" }, fields: { type: "object" }, limit: { type: "number" }, frame: { type: "string" } }),
  toolDef("browser_evaluate", "Evaluate a JavaScript expression in the page.", { expression: { type: "string" } }, ["expression"]),
  toolDef("browser_console_messages", "Return console messages logged by the page."),
  toolDef("browser_scroll", "Scroll once, optionally waiting for a change.", { direction: { type: "string" }, amount: { type: "number" }, selector: { type: "string" }, frame: { type: "string" }, expect: { type: "object" }, timeout: { type: "number" } }),
  toolDef("browser_wait_for", "Wait for a selector to appear.", { selector: { type: "string" }, timeout: { type: "number" } }, ["selector"]),
  toolDef("browser_wait_for_text", "Wait for text to appear in the page.", { text: { type: "string" }, timeout: { type: "number" } }, ["text"]),
  toolDef("browser_wait_for_change", "Wait for a bounded declarative change from the current state.", { expect: { type: "object" }, frame: { type: "string" }, timeout: { type: "number" } }, ["expect"]),
  toolDef("browser_screenshot", "Capture the viewport as a PNG saved to path.", { path: { type: "string" }, full_page: { type: "boolean" } }, ["path"]),
  toolDef("browser_upload_image", "Attach a user-requested local PNG, JPEG, WebP, or GIF through a visible file input or upload button. Returns verified attachment metadata, not server acceptance. Inspect the page before submitting or retrying.", { ref: { type: "string" }, selector: { type: "string" }, path: { type: "string" } }, ["path"]),
  toolDef("browser_download", "Capture a download through a visible ref or selector, or retrieve a URL through the authenticated task page; save only after validation.", { url: { type: "string" }, ref: { type: "string" }, selector: { type: "string" }, path: { type: "string" }, min_bytes: { type: "number" }, expected_sha256: { type: "string" }, expected_content_type: { type: "string" }, signature_hex: { type: "string" } }, ["path"]),
  toolDef("browser_save_media", "Save a visible image or canvas through the authenticated browser context without exposing its source URL.", { ref: { type: "string" }, selector: { type: "string" }, path: { type: "string" }, reject_source_sha256: { type: "string" }, min_bytes: { type: "number" }, expected_sha256: { type: "string" }, expected_content_type: { type: "string" }, signature_hex: { type: "string" } }, ["path"]),
  toolDef("browser_tab_new", "Open a new tab, optionally navigating to a URL.", { url: { type: "string" } }),
  toolDef("browser_tab_list", "List open tabs."),
  toolDef("browser_tab_switch", "Switch the active tab by index.", { index: { type: "number" } }, ["index"]),
  toolDef("browser_tab_close", "Close a tab by index (default active).", { index: { type: "number" } }),
  toolDef("browser_configure", "Adjust runtime settings for the browser session without restarting the server.", { humanize: { type: "boolean", description: "Enable or disable simulated human behavior (typing delays, curved mouse movement, navigation delays) for all subsequent actions in this session." } }),
  toolDef("browser_rotate_proxy", "Close the active browser context and rotate the configured proxy session to the next pool proxy. Clears bound auth associations by default.", { retain_associations: { type: "boolean", description: "Preserve existing saved auth associations across proxy rotation (default false)." } }),
  toolDef("browser_close", "Close the browser and reset state."),
];

if (MANAGED_ROUTING) {
  for (const name of ["browser_takeover", "browser_handback"]) {
    const index = TOOLS.findIndex(tool => tool.name === name);
    if (index >= 0) TOOLS.splice(index, 1);
  }
  Object.assign(TOOLS.find(tool => tool.name === "browser_navigate").inputSchema.properties, {
    authentication: { type: "string", enum: ["auto", "anonymous"], description: "Prefer saved authentication, or explicitly browse anonymously." },
    state: { type: "string", description: "Saved account name when more than one account matches." },
  });
}
const EXPECT_SCHEMA = {
  type: "object",
  description: "Observe a fresh change. A response confirms only the response, not task success.",
  properties: {
    kind: { type: "string", enum: ["visible", "hidden", "text", "count_increase", "new", "url", "popup", "response"] },
    selector: { type: "string" }, text: { type: "string" },
    url: { type: "string", description: "Exact expected URL for url events." },
    path: { type: "string", description: "Exact same-origin response path without query." },
    status: { type: "integer", minimum: 100, maximum: 599 },
  }, required: ["kind"],
};
for (const tool of TOOLS) {
  if (["browser_click", "browser_fill_form", "browser_scroll", "browser_wait_for_change"].includes(tool.name)) tool.inputSchema.properties.expect = EXPECT_SCHEMA;
  if (tool.name === "browser_fill_form") tool.inputSchema.properties.timeout = { type: "number", description: "Submission observation budget in seconds." };
  if (["browser_fill", "browser_fill_form", "browser_type", "browser_select_option", "browser_press_key", "browser_get_attribute", "browser_count", "browser_wait_for", "browser_wait_for_text", "browser_upload_image", "browser_download", "browser_save_media"].includes(tool.name)) {
    tool.inputSchema.properties.frame = { type: "string", description: "Opaque frame ID from browser_frames." };
  }
}
const TOOL_NAMES = new Set(TOOLS.map((t) => t.name));

let chromium = null;
let browser = null;
let context = null;
let resolvedRuntime = null;
let proxySession = null;
let proxyRelay = null;
let getCaptchaProxy = null;
let pages = [];
let activeIndex = 0;
const consoleMessages = [];
const hydratedOrigins = new Map();
const verifiedOrigins = new Set();
const originHealthContexts = new Map();
const originHealthResults = new Map();
const frameIds = new Map();
const references = new Map();
const navigationStatuses = new WeakMap();
const pendingNavigationResponses = new WeakMap();
const backgroundAccessFailures = new WeakMap();
let refCounter = 0;
let activeRequest = null;
let bindingRevision = 0;
let humanControl = null;
let inspectionRequired = false;
let handbackPage = null;
let sessionLost = false;
let takeoverLost = false;
let recoveryRequired = false;
const privateOutputValues = new Set();
let managedRole = "task";
let managedAuthentication = null;
let managedScope = null;
let managedBinding = null;
let managedRestoration = null;
let managedPendingFallback = null;
let managedUnknownAction = false;
const managedFallbacks = new Map();
const managedRenewalFailures = new Map();
const renewalKey = scope => JSON.stringify([scope.record, scope.origin, scope.proxySession, scope.proxyGeneration]);
let managedTransition = { reason: "anonymous-task", nextAction: "continue" };

function currentManagedScope(scope) {
  try {
  if (!scope || !candidateStateNames().includes(scope.record)) return null;
  const loaded = loadStateForOrigin({ configDir: CONFIG_DIR, name: scope.record, origin: scope.origin });
  if (!loaded) return null;
    const proxyBinding = TASK_CONFIG.proxy ? getSessionAuthRecords(CONFIG_DIR, TASK_CONFIG.proxy.session, loaded) : null;
    if (TASK_CONFIG.proxy && !proxyBinding?.authRecords.includes(loaded.name)) return null;
  return {
    sessionID: NATIVE_SESSION_ID, record: loaded.name, generation: loaded.generation, origin: scope.origin,
    proxySession: TASK_CONFIG.proxy?.session ?? null, proxyGeneration: proxyBinding?.generation ?? null,
  };
  } catch {
    // Storage and registry faults invalidate admission. Never infer a new
    // account or silently continue with the previously hydrated credentials.
    return null;
  }
}

async function prepareManagedNavigation(args) {
  if (!MANAGED_ROUTING) return;
  if (args.authentication !== undefined && !["auto", "anonymous"].includes(args.authentication)) {
    throw new Error("authentication must be auto or anonymous");
  }
  if (args.state !== undefined && typeof args.state !== "string") throw new Error("state must be a saved account name");
  const origin = new URL(args.url).origin;
  const anonymous = args.authentication === "anonymous";
  let loaded = null;
  if (!anonymous && CONFIG_DIR) {
    const eligible = new Set(candidateStateNames());
    const matches = listStates(CONFIG_DIR).filter(record => eligible.has(record.name) &&
      record.origins.includes(origin) && (args.state === undefined || args.state === record.name));
    if (matches.length > 1) throw new Error("multiple saved accounts match; specify state");
    if (args.state && !matches.length) throw new Error("selected saved account does not match this origin or proxy binding");
    if (matches.length) loaded = loadStateForOrigin({ configDir: CONFIG_DIR, name: matches[0].name, origin });
  }
  const proxyBinding = loaded && TASK_CONFIG.proxy ? getSessionAuthRecords(CONFIG_DIR, TASK_CONFIG.proxy.session, loaded) : null;
  if (loaded && TASK_CONFIG.proxy && !proxyBinding?.authRecords.includes(loaded.name)) throw new Error("authentication proxy binding changed; inspect before retrying");
  const scope = loaded ? {
    sessionID: NATIVE_SESSION_ID, record: loaded.name, generation: loaded.generation, origin,
    proxySession: TASK_CONFIG.proxy?.session ?? null, proxyGeneration: proxyBinding?.generation ?? null,
  } : null;
  const fallback = scope ? managedFallbacks.get(JSON.stringify(scope)) : null;
  if (scope) {
    for (const [key, grant] of managedFallbacks) {
      if (grant.record === scope.record && (grant.generation !== scope.generation ||
          grant.proxySession !== scope.proxySession || grant.proxyGeneration !== scope.proxyGeneration)) managedFallbacks.delete(key);
    }
  }
  const selection = routeBrowser({ authentication: scope, fallback, anonymous });
  const binding = JSON.stringify([selection.role, loaded?.name ?? null, loaded?.generation ?? null, origin, anonymous]);
  if (managedBinding !== binding) {
    if (managedUnknownAction) throw new Error("action outcome unknown; reconcile it before changing browser scope");
    if (lastDenial?.retryable === false) throw new Error("access denial prohibits automatic browser transition; stop and report");
    await closeBrowser({ preserveDenial: true });
    TASK_CONFIG = taskRoleConfig(SOURCE_CONFIG, selection.role);
    managedRole = selection.role;
    managedRestoration = null;
    managedBinding = binding;
  }
  managedAuthentication = loaded;
  managedScope = scope;
  managedPendingFallback = null;
  managedTransition = selection;
}

async function assessManagedRestoration(page, status, args) {
  if (!MANAGED_ROUTING || !managedAuthentication) return null;
  const loaded = managedAuthentication;
  if (loaded.health) {
    const assessment = await evaluatePageHealth(page, loaded.health, {
      httpStatus: status, approvedOrigins: loaded.origins,
    });
    originHealthContexts.set(managedScope.origin, loaded.health);
    originHealthResults.set(managedScope.origin, assessment);
    managedRestoration = classifyRestoration({ health: loaded.health, live: assessment.live, approvedOrigins: loaded.origins });
    // Inspect the saved account location once when a task document has no
    // account controls. Never navigate away from or mutate the task page.
    if (managedRestoration.state === "inconclusive" && status >= 200 && status < 400 &&
        new URL(page.url()).origin === managedScope.origin &&
        loaded.health.checkUrl && new URL(loaded.health.checkUrl).origin === managedScope.origin &&
        page.url() !== loaded.health.checkUrl && !managedUnknownAction) {
      const reference = await context.newPage();
      try {
        const response = await reference.goto(loaded.health.checkUrl, { waitUntil: "domcontentloaded", timeout: 5000 });
        const referenceStatus = response?.status() ?? null;
        const classification = await navigationClassification(reference, referenceStatus, 1000);
        if (!classification && !proxyRelay?.getLastFailure()) {
          const checked = await evaluatePageHealth(reference, loaded.health, {
            httpStatus: referenceStatus, approvedOrigins: loaded.origins,
          });
          managedRestoration = classifyRestoration({ health: loaded.health, live: checked.live, approvedOrigins: loaded.origins });
          originHealthResults.set(managedScope.origin, checked);
        }
      } catch { /* Missing or denied evidence remains inconclusive; never retry. */ }
      finally { await reference.close().catch(() => {}); }
    }
  } else {
    let visible = false;
    if (loaded.verification?.selector && new URL(page.url()).origin === managedScope.origin && status >= 200 && status < 400) {
      visible = await page.locator(loaded.verification.selector).first().isVisible().catch(() => false);
    }
    if (visible) verifiedOrigins.add(managedScope.origin);
    else verifiedOrigins.delete(managedScope.origin);
    managedRestoration = { state: visible ? "authenticated" : "inconclusive", reason: "legacy-account-reference" };
  }
  const fallback = managedFallbacks.get(JSON.stringify(managedScope));
  const previousFailure = managedRenewalFailures.get(renewalKey(managedScope));
  managedTransition = routeBrowser({
    authentication: managedScope, fallback, restoration: managedRestoration.state, restorationRole: managedRole,
    renewed: previousFailure !== undefined && previousFailure !== managedScope.generation,
  });
  if (managedRole === "authenticated-task-fallback" && managedRestoration.state === "unauthenticated" && previousFailure === undefined) {
    managedRenewalFailures.set(renewalKey(managedScope), managedScope.generation);
  }
  if (managedTransition.nextAction === "request-fallback") {
    // This result is intercepted by the native adapter. No model input can
    // authorize a launch. Standalone MCP clients receive a clear stop outcome.
    if (!NATIVE_SESSION_ID || !NATIVE_CAPABILITY) {
      managedTransition = { ...managedTransition, nextAction: "stop", reason: "native-fallback-authority-unavailable" };
    } else {
      managedPendingFallback = { args: { ...args }, scope: { ...managedScope } };
      return {
        ...text("authentication restoration failed; native fallback permission required"),
        _meta: { prometheusRouting: { action: "request-fallback", scope: { ...managedScope } } },
      };
    }
  }
  return null;
}

function protectOutput(value) { if (typeof value === 'string' && value) privateOutputValues.add(value); }
function protectCaptchaValue(value) {
  if (typeof value === 'string') protectOutput(value);
  else if (value && typeof value === 'object') for (const child of Object.values(value)) protectCaptchaValue(child);
}
function captchaProxyReason(type) {
  const kind = CAPTCHA_TYPES[type]?.proxy, mode = TASK_CONFIG.captcha?.proxyMode;
  if (!kind) return 'unsupported_task';
  if (kind === 'required' && (!TASK_CONFIG.proxy || mode === 'proxyless')) return 'pinned_proxy_required';
  if (TASK_CONFIG.proxy && kind !== 'none' && !mode) return 'proxy_disclosure_required';
  if (TASK_CONFIG.proxy && mode === 'browser' && kind === 'proxyless-only') return 'proxy_not_supported';
  return null;
}

function frameId(frame) {
  if (!frameIds.has(frame)) frameIds.set(frame, `f${frameIds.size + 1}-${randomUUID().slice(0, 8)}`);
  return frameIds.get(frame);
}

function targetFrame(page, args = {}) {
  if (!args.frame) return page.mainFrame();
  const frame = page.frames().find(candidate => frameId(candidate) === args.frame);
  if (!frame || frame.isDetached()) throw new Error("frame is stale or not in the active page");
  return frame;
}

function invalidateFrame(frame) {
  for (const [ref, entry] of references) if (entry.frame === frame) { references.delete(ref); void entry.handle.dispose().catch(() => {}); }
}

function registerPage(page) {
  if (pages.includes(page)) return;
  bindingRevision++;
  pages.push(page);
  page.on("request", request => {
    try {
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
        bindingRevision++;
        navigationStatuses.delete(page);
        pendingNavigationResponses.delete(page);
        backgroundAccessFailures.delete(page);
      }
    } catch { /* Detached frames cannot establish navigation evidence. */ }
  });
  page.on("response", response => {
    try {
      const request = response.request();
      if (request.isNavigationRequest() && response.frame() === page.mainFrame()) {
        const evidence = { url: response.url(), status: response.status() };
        pendingNavigationResponses.set(page, evidence);
      }
      // A successful document can still have denied login/API calls. Report
      // bounded metadata only, separately from document denial/retry policy.
      if (!humanControl && !inspectionRequired && ["fetch", "xhr"].includes(request.resourceType()) && [401, 403].includes(response.status())) {
        const url = sanitizeDenialUrl(response.url());
        if (!url) return;
        const failure = { url, status: response.status(), resourceType: request.resourceType() };
        const failures = backgroundAccessFailures.get(page) || [];
        const previous = failures.findIndex(entry => entry.url === url && entry.status === failure.status && entry.resourceType === failure.resourceType);
        if (previous >= 0) failures.splice(previous, 1);
        failures.push(failure);
        backgroundAccessFailures.set(page, failures.slice(-20));
      }
    } catch { /* A detached frame is not evidence. */ }
  });
  page.on("framenavigated", frame => {
    invalidateFrame(frame);
    if (frame === page.mainFrame()) {
      bindingRevision++;
      const evidence = pendingNavigationResponses.get(page);
      navigationStatuses.delete(page);
      if (evidence?.url === frame.url()) navigationStatuses.set(page, evidence.status);
      pendingNavigationResponses.delete(page);
    }
  });
  page.on("framedetached", frame => { invalidateFrame(frame); frameIds.delete(frame); });
  page.on("close", () => { bindingRevision++; for (const frame of page.frames()) { invalidateFrame(frame); frameIds.delete(frame); } });
  page.on("console", (msg) => {
    if (consoleMessages.length < 500) {
      consoleMessages.push(sanitizePoolProxyError(`[${msg.type()}] ${msg.text()}`, TASK_CONFIG));
    }
  });
}

async function ensureContext() {
  if (sessionLost) await closeBrowser({ preserveTakeoverLoss: true });
  if (takeoverLost) throw new Error("original human-control session lost; close the task before starting a new session");
  if (context) return context;
  if (!chromium) ({ chromium } = await import("playwright"));
  ({
    browser,
    context,
    runtime: resolvedRuntime,
    proxySession = null,
    proxyRelay = null,
    getCaptchaProxy = null,
  } = await createTaskContext(chromium, TASK_CONFIG, undefined, { configDir: CONFIG_DIR }));
  const ownerContext = context, ownerBrowser = browser;
  if (MANAGED_ROUTING && managedScope) {
    const approved = managedAuthentication.origins.slice();
    await context.route("**/*", async route => {
      const request = route.request();
      if (request.isNavigationRequest()) {
        let topLevel = false;
        try { topLevel = request.frame().parentFrame() === null; } catch {}
        if (topLevel && !approved.includes(new URL(request.url()).origin)) {
          return route.abort("blockedbyclient");
        }
      }
      return route.fallback();
    });
  }
  const lost = () => {
    if (context !== ownerContext || browser !== ownerBrowser) return;
    sessionLost = true;
    recoveryRequired = true;
    if (humanControl || inspectionRequired) takeoverLost = true;
    bindingRevision++;
    activeRequest?.controller.abort();
  };
  ownerContext.once("close", lost);
  ownerBrowser.once("disconnected", lost);
  try {
  context.setDefaultTimeout(DEFAULT_TIMEOUT);
  pages = [];
  const attached = TASK_CONFIG.executionMode === "external-cdp" && Boolean(TASK_CONFIG.cdpOptions?.endpoint);
  if (!attached) context.on("page", registerPage);
  const existing = !attached && typeof context.pages === "function" ? context.pages() : [];
  if (existing.length) for (const p of existing) registerPage(p);
  else registerPage(await context.newPage());
  activeIndex = 0;
  if (sessionLost || !ownerBrowser.isConnected()) throw new Error("task context lost during initialization; request a fresh navigation");
  return context;
  } catch (error) {
    await closeBrowser({ preserveTakeoverLoss: true });
    throw error;
  }
}

function activePage() {
  const page = pages[activeIndex];
  if (!page || page.isClosed()) throw new Error("no active page is open; call browser_navigate first");
  return page;
}

async function ensureActivePage() {
  await ensureContext();
  pages = pages.filter((page) => !page.isClosed());
  if (!pages.length) registerPage(await context.newPage());
  if (activeIndex >= pages.length) activeIndex = pages.length - 1;
  return pages[activeIndex];
}

async function closeBrowser({ preserveTakeoverLoss = false, preserveDenial = false } = {}) {
  bindingRevision++;
  humanControl = null;
  inspectionRequired = false;
  handbackPage = null;
  sessionLost = false;
  if (!preserveTakeoverLoss) takeoverLost = false;
  if (!preserveTakeoverLoss) recoveryRequired = false;
  const toClose = browser;
  const ownedPages = TASK_CONFIG.executionMode === "external-cdp" && TASK_CONFIG.cdpOptions?.endpoint ? pages.slice() : [];
  browser = null;
  context = null;
  resolvedRuntime = null;
  proxySession = null;
  getCaptchaProxy = null;
  proxyRelay = null;
  pages = [];
  activeIndex = 0;
  hydratedOrigins.clear();
  verifiedOrigins.clear();
  originHealthContexts.clear();
  originHealthResults.clear();
  references.clear();
  frameIds.clear();
  consoleMessages.length = 0;
  if (!preserveDenial) clearDenialState();
  for (const page of ownedPages) { try { await page.close(); } catch {} }
  if (toClose) { try { await toClose.close(); } catch {} }
}

function candidateStateNames() {
  if (!CONFIG_DIR) return [];
  if (TASK_CONFIG.proxy) {
    let record;
    try { record = getSessionAuthRecords(CONFIG_DIR, TASK_CONFIG.proxy.session); } catch { return []; }
    const allowed = record && (!proxySession || record.generation === proxySession.generation)
      ? record.authRecords
      : [];
    if (!STATE_NAMES.length) return allowed;
    const allowedSet = new Set(allowed);
    return STATE_NAMES.filter((name) => allowedSet.has(name));
  }
  if (STATE_NAMES.length) return STATE_NAMES;
  try { return listStates(CONFIG_DIR).map((m) => m.name); } catch { return []; }
}

function resolveSavedHealthForOrigin(origin) {
  if (!origin) return null;
  if (hydratedOrigins.has(origin)) {
    const entry = hydratedOrigins.get(origin);
    return {
      origin,
      origins: entry.origins || [origin],
      verification: entry,
      health: originHealthContexts.get(origin) || null,
    };
  }
  if (!CONFIG_DIR) return null;
  for (const name of candidateStateNames()) {
    let loaded;
    try { loaded = loadStateForOrigin({ configDir: CONFIG_DIR, name, origin }); } catch { continue; }
    if (!loaded) continue;
    return {
      name,
      origin,
      origins: loaded.origins || [origin],
      verification: loaded.verification,
      health: loaded.health || null,
    };
  }
  return null;
}

function resolveTargetHealthOrigin(requestedOrigin) {
  if (requestedOrigin !== undefined) {
    let parsed;
    try { parsed = new URL(requestedOrigin); } catch { throw new Error("origin must be a valid http(s) URL or origin"); }
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error("origin must be http(s)");
    return parsed.origin;
  }
  const page = pages[activeIndex];
  let pageOrigin = null;
  if (page && !page.isClosed()) {
    try {
      const parsed = new URL(page.url());
      if (parsed.protocol === "https:" || parsed.protocol === "http:") pageOrigin = parsed.origin;
    } catch {}
  }
  if (pageOrigin && resolveSavedHealthForOrigin(pageOrigin)) return pageOrigin;
  if (pageOrigin) {
    for (const [hydratedOrigin, health] of originHealthContexts) {
      if (health?.signals?.externalAuthOrigins?.includes(pageOrigin)) return hydratedOrigin;
    }
  }
  if (hydratedOrigins.size === 1) return [...hydratedOrigins.keys()][0];
  if (CONFIG_DIR) {
    const origins = new Set();
    for (const name of candidateStateNames()) {
      const rows = listStates(CONFIG_DIR).filter((m) => m.name === name);
      for (const row of rows) for (const o of row.origins || []) origins.add(o);
    }
    if (origins.size === 1) return [...origins][0];
    if (origins.size > 1) throw new Error("multiple saved origins exist; pass origin explicitly");
  }
  return pageOrigin;
}

async function maybeHydrate(url) {
  if (!CONFIG_DIR) return;
  let origin;
  try { origin = new URL(url).origin; } catch { return; }
  if (MANAGED_ROUTING) {
    if (!managedAuthentication || !managedAuthentication.origins.includes(origin)) return null;
    const current = currentManagedScope(managedScope);
    if (!current || ["record", "generation", "origin", "proxySession", "proxyGeneration", "sessionID"]
      .some(key => current[key] !== managedScope[key])) throw new Error("authentication scope changed before hydration");
    if (hydratedOrigins.has(origin)) return { origin, ...hydratedOrigins.get(origin), health: managedAuthentication.health || null };
    await hydrateBrowserState(context, managedAuthentication);
    const verification = managedAuthentication.verification || { method: "user-confirmed" };
    hydratedOrigins.set(origin, { ...verification, origins: managedAuthentication.origins });
    return { origin, ...verification, origins: managedAuthentication.origins, health: managedAuthentication.health || null };
  }
  if (hydratedOrigins.has(origin)) {
    return { origin, ...hydratedOrigins.get(origin), health: originHealthContexts.get(origin) || null };
  }
  let stateWithoutVerification = false;
  for (const name of candidateStateNames()) {
    let loaded;
    try { loaded = loadStateForOrigin({ configDir: CONFIG_DIR, name, origin }); } catch { continue; }
    if (!loaded) continue;
    if (!loaded.verification?.selector && !["user-confirmed", "independent-restoration"].includes(loaded.verification?.method)) {
      stateWithoutVerification = true;
      continue;
    }
    await hydrateBrowserState(context, loaded);
    hydratedOrigins.set(origin, { ...loaded.verification, origins: loaded.origins });
    if (loaded.health) originHealthContexts.set(origin, loaded.health);
    return { origin, ...loaded.verification, origins: loaded.origins, health: loaded.health || null };
  }
  if (stateWithoutVerification) {
    throw new Error("saved login state has no account verification selector; complete a new login capture");
  }
  return null;
}

async function verifyHydratedAccount(page, hydration) {
  if (!hydration) return;
  if (new URL(page.url()).origin !== hydration.origin) {
    verifiedOrigins.delete(hydration.origin);
    return;
  }
  if (["user-confirmed", "independent-restoration"].includes(hydration.method)) {
    if (hydration.health) {
      const assessment = await evaluatePageHealth(page, hydration.health, {
        httpStatus: navigationStatuses.get(page) ?? null,
        approvedOrigins: hydration.origins || [hydration.origin],
      });
      originHealthResults.set(hydration.origin, assessment);
      // Inferred DOM health is advisory, never account verification.
      if (assessment.status === "unhealthy") verifiedOrigins.delete(hydration.origin);
    }
    return;
  }
  let visible = false;
  try { visible = await page.locator(hydration.selector).first().isVisible(); } catch {}
  if (!visible) {
    verifiedOrigins.delete(hydration.origin);
    throw new Error("saved login state has no visible account evidence in the task browser; complete a new login capture");
  }
  verifiedOrigins.add(hydration.origin);
}

const REF_TAG = "data-cw-ref";
const INTERACTIVE_SELECTOR =
  "a[href], button, input, textarea, select, [contenteditable]:not([contenteditable=false]), [role=button], [role=link], [role=textbox], [onclick], [tabindex]";
const isElementDisabled = (el) =>
  el.matches(":disabled") ||
  el.getAttribute("aria-disabled") === "true" ||
  el.hasAttribute("data-visually-disabled") ||
  Boolean(el.closest("[inert]"));

async function tagInteractive(page, limit, args = {}) {
  const frame = targetFrame(page, args);
  for (let current = frame; current.parentFrame(); current = current.parentFrame()) {
    const host = await current.frameElement();
    try { if (!(await host.isVisible())) return []; }
    finally { await host.dispose(); }
  }
  invalidateFrame(frame);
  const start = refCounter;
  refCounter += 501;
  const items = await frame.evaluate(
    ({ sel, attr, cap, start }) => {
      const isVisible = (el) => {
        if (el.matches('input[type="hidden"]')) return false;
        if (typeof el.checkVisibility === "function" && !el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
        const style = getComputedStyle(el);
        if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return false;
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };
      const isDisabled = (el) =>
        el.matches(":disabled") || el.getAttribute("aria-disabled") === "true" ||
        el.hasAttribute("data-visually-disabled") || Boolean(el.closest("[inert]"));
      const nodes = Array.from(document.querySelectorAll(sel)).filter(isVisible).slice(0, cap);
      return nodes.map((el, i) => {
        const ref = `e${start + i + 1}`;
        el.setAttribute(attr, ref);
        const label = (el.innerText || (el.matches('input[type="button"],input[type="submit"]') ? el.value : "") || el.getAttribute("aria-label") || el.getAttribute("placeholder") || "").trim().slice(0, 80);
        return { ref, tag: el.tagName.toLowerCase(), type: el.getAttribute("type") || undefined, text: label, disabled: isDisabled(el) };
      });
    },
    { sel: INTERACTIVE_SELECTOR, attr: REF_TAG, cap: Math.max(0, Math.min(Number.isFinite(limit) ? Math.floor(limit) : 200, 500)), start },
  );
  for (const item of items) {
    const handle = await frame.locator(`[${REF_TAG}="${item.ref}"]`).elementHandle();
    if (handle) references.set(item.ref, { page, frame, handle });
  }
  return items;
}

function locatorFor(page, args) {
  if (args.ref) {
    const entry = references.get(args.ref);
    if (!entry || entry.page !== page || entry.frame.isDetached() || (args.frame && frameId(entry.frame) !== args.frame)) throw new Error("reference is stale or belongs to another page or frame");
    return entry.frame.locator(`[${REF_TAG}="${args.ref}"]`);
  }
  if (args.selector) return targetFrame(page, args).locator(args.selector);
  throw new Error("a ref or selector is required");
}

async function verifiedLocator(page, args) {
  const locator = locatorFor(page, args).first();
  if (args.ref) {
    const entry = references.get(args.ref);
    if (!entry || await locator.count() !== 1 || !(await locator.evaluate((el, original) => el === original && el.isConnected, entry.handle))) throw new Error("reference target changed; inspect the page again");
  }
  return locator;
}

async function assertActionable(locator, action, timeout = DEFAULT_TIMEOUT) {
  await locator.waitFor({ state: "visible", timeout });
  const ref = await locator.getAttribute(REF_TAG);
  const entry = ref ? references.get(ref) : null;
  if (entry && !(await locator.evaluate((el, original) => el === original, entry.handle))) throw new Error("reference target changed; inspect the page again");
  if (await locator.evaluate(isElementDisabled)) throw new Error(`${action} target is disabled`);
}

async function clickForEvent(page, locator, event, timeout) {
  let timer, received, closed;
  const pending = new Promise((resolve, reject) => {
    received = resolve;
    closed = () => reject(new Error(`${event} interrupted; inspect the page before retrying`));
    page.once(event, received);
    page.once("close", closed);
    timer = setTimeout(() => reject(new Error(`${event} timed out; inspect the page before retrying`)), timeout);
  });
  try { return (await Promise.all([pending, locator.click({ timeout })]))[0]; }
  finally { clearTimeout(timer); page.off(event, received); page.off("close", closed); }
}

async function readUploadImage(file) {
  if (typeof file !== "string" || !path.isAbsolute(file)) throw new Error("upload path must be absolute");
  const resolved = await realpath(file);
  if (CONFIG_DIR) {
    const root = await realpath(CONFIG_DIR);
    const relative = path.relative(root, resolved);
    if (relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))) {
      throw new Error("uploads from the private browser configuration directory are not allowed");
    }
  }
  if (!(await lstat(file)).isFile()) throw new Error("upload must be a regular file, not a directory or symlink");
  const handle = await open(file, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_UPLOAD_BYTES) throw new Error("upload must be a nonempty regular image within the upload byte limit");
    const buffer = Buffer.alloc(stat.size + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, null);
      if (!bytesRead) break;
      size += bytesRead;
    }
    if (size !== stat.size) throw new Error("upload file changed while reading; select it again");
    const bytes = buffer.subarray(0, size);
    let mimeType;
    if (size >= 24 && bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") mimeType = "image/png";
    else if (size >= 4 && bytes.subarray(0, 3).toString("hex") === "ffd8ff") mimeType = "image/jpeg";
    else if (size >= 12 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP") mimeType = "image/webp";
    else if (size >= 10 && ["GIF87a", "GIF89a"].includes(bytes.toString("ascii", 0, 6))) mimeType = "image/gif";
    else throw new Error("upload must have a PNG, JPEG, WebP, or GIF signature");
    return { name: path.basename(file), mimeType, buffer: bytes };
  } finally { await handle.close(); }
}

async function fillAndVerify(locator, value) {
  await assertActionable(locator, "fill");
  await locator.fill(value, { timeout: DEFAULT_TIMEOUT });
  const observed = await locator.evaluate((el) => "value" in el ? String(el.value) : el.isContentEditable ? el.innerText : el.textContent || "");
  if (observed !== value) throw new Error("fill verification failed: visible control value did not match");
}

function boundedWaitMs(seconds) {
  if (seconds !== undefined && (!Number.isFinite(seconds) || seconds <= 0)) throw new Error("timeout must be a positive number of seconds");
  return Math.min(Number.isFinite(seconds) ? seconds * 1000 : DEFAULT_TIMEOUT, MAX_WAIT_MS);
}

function validateExpectation(expect) {
  if (!expect || typeof expect !== "object" || Array.isArray(expect)) throw new Error("expect must be an object");
  const kinds = ["visible", "hidden", "text", "count_increase", "new", "url", "popup", "response"];
  if (!kinds.includes(expect.kind)) throw new Error("invalid expectation kind");
  if (["visible", "hidden", "text", "count_increase", "new"].includes(expect.kind) && (typeof expect.selector !== "string" || !expect.selector.trim())) throw new Error("expect.selector is required");
  if (expect.kind === "text" && typeof expect.text !== "string") throw new Error("expect.text is required");
  if (expect.kind === "url" && (typeof expect.url !== "string" || !expect.url)) throw new Error("expect.url is required");
  if (expect.kind === "response" && (typeof expect.path !== "string" || !expect.path.startsWith("/") || expect.path.includes("?") || expect.path.includes("#"))) throw new Error("response path must be an exact path without query or fragment");
  if (expect.status !== undefined && (!Number.isInteger(expect.status) || expect.status < 100 || expect.status > 599)) throw new Error("invalid expected status");
}

async function observationState(frame, expect) {
  if (["url", "popup", "response"].includes(expect.kind)) return null;
  const locator = frame.locator(expect.selector);
  const count = await locator.count();
  const visible = count > 0 && await locator.first().isVisible();
  const value = expect.kind === "text" && count ? (await locator.first().textContent() || "").slice(0, 4096) : null;
  return { count, visible, value };
}

function changed(expect, before, after) {
  if (expect.kind === "new" || expect.kind === "count_increase") return after.count > before.count;
  if (expect.kind === "visible") return !before.visible && after.visible;
  if (expect.kind === "hidden") return before.visible && !after.visible;
  if (expect.kind === "text") return after.visible && after.value?.includes(expect.text) && before.value !== after.value;
  return false;
}

async function observeChange(page, frame, expect, timeout, signal, action) {
  validateExpectation(expect);
  const started = Date.now();
  const before = await observationState(frame, expect);
  const initialUrl = page.url();
  let event = null;
  let denial = null;
  let denialUrl = null;
  let eventUrl = null;
  let navigationStatus = null;
  const errors = [];
  const onPopup = () => { event = { kind: "popup" }; };
  const onResponse = response => {
    try {
      const url = new URL(response.url());
      if (url.origin === new URL(initialUrl).origin && response.status() >= 400 && errors.length < 10) errors.push({ kind: "http_error", status: response.status() });
      if (response.request().isNavigationRequest() && response.frame() === page.mainFrame()) {
        navigationStatus = response.status();
        if (response.status() === 401 || response.status() === 403) {
          denial = { kind: "navigation", status: response.status() };
          denialUrl = response.url();
        }
      }
      if (url.origin === new URL(initialUrl).origin && url.pathname === expect.path) {
        event = { kind: "response", status: response.status() };
        eventUrl = response.url();
      }
    } catch { /* Non-HTTP URLs are not evidence. */ }
  };
  if (expect.kind === "popup") page.on("popup", onPopup);
  if (action || expect.kind === "response") page.on("response", onResponse);
  let dispatched = false;
  try {
    if (signal?.aborted) return { status: "not_attempted", reason: "cancelled" };
    if (action) {
      try { await action(Math.max(1, timeout - (Date.now() - started))); dispatched = true; }
      catch { return { status: "unknown", reason: "action_interrupted", diagnostic: "inspect the page before retrying" }; }
    }
    while (Date.now() - started < timeout && !signal?.aborted) {
      if (page.isClosed() || frame.isDetached()) return { status: action ? "unknown" : "unresolved", reason: "target_closed" };
      const proxyFailure = proxyRelay?.getLastFailure();
      if (proxyFailure) {
        return {
          status: action && dispatched ? "unknown" : "unresolved",
          reason: proxyFailure.kind,
          message: proxyFailure.message,
          ...(action ? { diagnostic: "proxy failure after action dispatch; inspect the page before retrying manually" } : {}),
        };
      }
      if (denial) {
        recordDenial(denial.status, denialUrl || page.url());
        return { status: "access_denied", evidence: denial };
      }
      if (navigationStatus !== null) {
        const classification = await navigationClassification(page, navigationStatus, Math.max(1, timeout - (Date.now() - started)));
        if (/challenge detected|access denied/i.test(classification)) return { status: "access_denied", evidence: { kind: "navigation", status: navigationStatus } };
        navigationStatus = null;
      }
      if (expect.kind === "url" && page.url() !== initialUrl && page.url() === expect.url) return { status: "confirmed", evidence: { kind: "url" } };
      if (event) {
        if (event.status === 401 || event.status === 403) {
          recordDenial(event.status, eventUrl || page.url());
          return { status: "access_denied", evidence: event };
        }
        if (expect.kind !== "response" || expect.status === undefined || event.status === expect.status) return { status: "confirmed", evidence: event };
      }
      if (before) {
        try { if (changed(expect, before, await observationState(frame, expect))) return { status: "confirmed", evidence: { kind: expect.kind } }; }
        catch (error) { if (!/execution context|navigation|context was destroyed/i.test(String(error))) throw error; }
      }
      await new Promise(resolve => {
        const timer = setTimeout(done, Math.min(50, Math.max(1, timeout - (Date.now() - started))));
        function done() { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); }
        signal?.addEventListener("abort", done, { once: true });
      });
    }
    return { status: action && dispatched ? "unknown" : "unresolved", reason: signal?.aborted ? "cancelled" : "timeout", ...(event ? { evidence: event } : {}), ...(errors.length ? { diagnostics: errors } : {}), ...(action ? { diagnostic: "inspect the page before retrying" } : {}) };
  } catch {
    return { status: action ? "unknown" : "unresolved", reason: "observation_interrupted", ...(action ? { diagnostic: "inspect the page before retrying" } : {}) };
  } finally {
    page.off("popup", onPopup);
    page.off("response", onResponse);
  }
}

async function navigationClassification(page, status, timeout = DEFAULT_TIMEOUT) {
  const denied = status === 401 || status === 403;
  try {
    const title = await page.title();
    const challengeTitle = /^(?:just a moment[.!\s…]*|checking your browser.*|attention required.*cloudflare.*|verify (?:that )?you are human[.!\s]*)$/i.test(title.trim());
    if (!denied && !challengeTitle) {
      if (status && status >= 200 && status < 400) recordHealthyNavigation(page.url());
      return status && status >= 400 ? ", HTTP error" : "";
    }
    const body = await page.locator("body").innerText({ timeout: Math.max(1, Math.min(timeout, 1000)) });
    const challengeBody = /checking your browser|verify (?:that )?you are human|performing security verification|enable javascript and cookies to continue/i.test(body);
    if (denied ? /cloudflare|just a moment|checking your browser|verify you are human/i.test(`${title}\n${body}`) : challengeTitle && challengeBody) {
      const denial = recordDenial(status, page.url(), true);
      return `, Cloudflare challenge detected; retryable: ${denial.retryable} — do not retry automatically`;
    }
  } catch {}
  if (denied) {
    const denial = recordDenial(status, page.url());
    return `, access denied; retryable: ${denial.retryable} — ${denial.reason}`;
  }
  if (status && status >= 200 && status < 400) recordHealthyNavigation(page.url());
  return status && status >= 400 ? ", HTTP error" : "";
}

// Structured denial diagnostics with a private in-memory 15-minute TTL cache.
// Cache entries are keyed by SHA-256(exactUrl + settings) and never serialized.
// A missing or expired entry implies the URL/configuration is healthy to try;
// the cache is not a historical log and clears on browser_close or process exit.
const denialCache = new Map();
let lastDenial = null;
let lastDenialExpiresAt = 0;

function pruneDenialCache(now = Date.now()) {
  for (const [key, entry] of denialCache) {
    if (entry.expiresAt <= now) denialCache.delete(key);
  }
  if (lastDenial && lastDenialExpiresAt <= now) {
    lastDenial = null;
    lastDenialExpiresAt = 0;
  }
}

function clearDenialState() {
  denialCache.clear();
  lastDenial = null;
  lastDenialExpiresAt = 0;
}

function normalizedPrivateUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return "";
  try {
    const parsed = new URL(rawUrl);
    parsed.hash = "";
    return parsed.href;
  } catch {
    return rawUrl;
  }
}

function sanitizeDenialUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return null;
  }
}

function denialSettingsSnapshot(pageUrl) {
  const configured = {};
  for (const key of ["channel", "profile", "identityProfile", "executionMode", "automationCompatibility", "humanize"]) {
    if (TASK_CONFIG[key] !== undefined) configured[key] = TASK_CONFIG[key];
  }
  const effective = { ...configured, humanize: Boolean(SESSION_CONFIG.humanize) };
  let origin = null;
  try { origin = pageUrl ? new URL(pageUrl).origin : null; } catch {}
  effective.authenticated = Boolean(origin && verifiedOrigins.has(origin));
  if (proxySession) {
    effective.proxyId = proxySession.proxyId;
    effective.proxyGeneration = proxySession.generation;
  }
  try {
    const info = context && resolvedRuntime ? resolvedRuntime : browserRuntimeInfo(TASK_CONFIG);
    effective.distribution = info.configuredDistribution;
    if (info.profile?.id) effective.profile = info.profile.id;
    if (TASK_CONFIG.contextOptions?.userAgent) effective.userAgent = "custom";
    else if (info.profile?.id) effective.userAgent = "profile";
    else effective.userAgent = "native-chromium";
  } catch { /* config may be incomplete before first context */ }
  return { configured, effective, origin };
}

function denialFingerprint(pageUrl, configured, effective) {
  return createHash("sha256")
    .update(JSON.stringify({ url: normalizedPrivateUrl(pageUrl), configured, effective }))
    .digest("hex");
}

function buildDenialSuggestions(effective, origin, challenge) {
  if (challenge) return [];
  if (MANAGED_ROUTING) return [
    ...(origin && !hydratedOrigins.has(origin) ? ["inspect whether the requested operation requires approved authentication"] : []),
    "inspect page and task access; HTTP errors alone do not authorize browser fallback",
  ];
  const suggestions = [];
  if (effective.userAgent === "custom" || TASK_CONFIG.automationCompatibility === false) {
    suggestions.push("remove custom contextOptions.userAgent and keep automationCompatibility: true");
  }
  if (["chromium-headless-shell", "chromium"].includes(effective.distribution)) {
    suggestions.push("switch channel to chrome or msedge");
  }
  if (!effective.profile && !TASK_CONFIG.profile && !TASK_CONFIG.identityProfile) {
    suggestions.push("configure a desktop profile (for example desktop-macos-chrome-fhd, desktop-windows-firefox-fhd, pw-desktop-firefox, or pw-desktop-safari) or identityProfile");
  }
  if (!TASK_CONFIG.executionMode || TASK_CONFIG.executionMode === "headless") {
    suggestions.push("try executionMode: virtual-display or headed for full browser rendering");
  }
  if (origin && !hydratedOrigins.has(origin)) {
    suggestions.push("capture or load saved authentication state for this origin before navigating");
  }
  if (!SESSION_CONFIG.humanize) {
    suggestions.push("enable humanize: true (via browser_configure or config) and review contextOptions (locale, timezoneId, viewport, colorScheme)");
  }
  if (TASK_CONFIG.proxy) {
    suggestions.push("rotate to the next configured proxy with browser_rotate_proxy");
  }
  return suggestions;
}

function recordHealthyNavigation(pageUrl) {
  const now = Date.now();
  pruneDenialCache(now);
  if (!denialCache.size && !lastDenial) return;
  const { configured, effective } = denialSettingsSnapshot(pageUrl);
  denialCache.delete(denialFingerprint(pageUrl, configured, effective));
  const sanitized = sanitizeDenialUrl(pageUrl);
  if (lastDenial && sanitized && lastDenial.url === sanitized) {
    lastDenial = null;
    lastDenialExpiresAt = 0;
  }
}

function recordDenial(status, pageUrl, challenge = false, stage = "http_response") {
  const now = Date.now();
  pruneDenialCache(now);
  const { configured, effective, origin } = denialSettingsSnapshot(pageUrl);
  const fingerprint = denialFingerprint(pageUrl, configured, effective);
  const repeated = denialCache.has(fingerprint);
  const expiresAt = now + DENIAL_TTL_MS;
  denialCache.set(fingerprint, { expiresAt });
  const retryable = !challenge && !repeated;
  const suggestions = retryable ? buildDenialSuggestions(effective, origin, challenge) : [];
  lastDenial = {
    stage,
    status,
    url: sanitizeDenialUrl(pageUrl),
    settings: { configured, effective },
    retryable,
    reason: challenge
      ? "managed challenge; stop and report"
      : repeated
        ? "same URL and settings already failed; stop and report"
        : "change settings from suggestions to retry, or stop",
    suggestions,
    at: new Date(now).toISOString(),
  };
  lastDenialExpiresAt = expiresAt;
  return lastDenial;
}

// A Chrome error-document commit can interrupt goto while the requested document's
// response is still arriving. Track only requests started for this invocation,
// including their redirect chain; never reuse the previous document's status.
function observeRequestedNavigation(page, url) {
  let expected;
  try { const parsed = new URL(url); parsed.hash = ""; expected = parsed.href; } catch { return null; }
  const requests = new Set();
  let status = null;
  let notify = null;
  const onRequest = request => {
    try {
      if (!request.isNavigationRequest() || request.frame() !== page.mainFrame()) return;
      const parsed = new URL(request.url()); parsed.hash = "";
      if (requests.has(request.redirectedFrom()) || (!requests.size && parsed.href === expected)) requests.add(request);
    } catch { /* Detached frames and non-URL requests cannot establish evidence. */ }
  };
  const onResponse = response => {
    if (!requests.has(response.request())) return;
    status = response.status();
    if (status >= 300 && status < 400) return;
    notify?.();
  };
  page.on("request", onRequest);
  page.on("response", onResponse);
  return {
    get status() { return status; },
    async waitForResponse(timeout) {
      if (status !== null && (status < 300 || status >= 400)) return;
      await new Promise(resolve => {
        const timer = setTimeout(resolve, timeout);
        notify = () => { clearTimeout(timer); resolve(); };
      });
    },
    close() { page.off("request", onRequest); page.off("response", onResponse); notify = null; },
  };
}

async function runObservedNavigation(page, url, remaining, navigate) {
  const observation = observeRequestedNavigation(page, url);
  try {
    return await navigate();
  } catch (error) {
    if (observation && /interrupted by another navigation|ERR_INVALID_AUTH_CREDENTIALS/i.test(String(error?.message)) && !proxyRelay?.getLastFailure()) {
      await observation.waitForResponse(Math.min(500, remaining()));
    }
    if (!proxyRelay?.getLastFailure() && (observation?.status === 401 || observation?.status === 403)) {
      const denial = recordDenial(observation.status, url, false, "navigation_commit");
      throw new Error(`access denied: requested document returned HTTP ${observation.status}; retryable: ${denial.retryable} — ${denial.reason}`);
    }
    throw error;
  } finally { observation?.close(); }
}

// Playwright does not expose history entries. Chromium's local CDP session can
// identify the intended history URL without making a request or changing mode.
// Other engines and unavailable sessions keep the existing generic-error path.
async function historyTarget(page, delta) {
  let session;
  try {
    const currentUrl = page.url();
    session = await page.context().newCDPSession(page);
    const { currentIndex, entries } = await session.send("Page.getNavigationHistory");
    if (page.url() !== currentUrl || entries[currentIndex]?.url !== currentUrl) return null;
    return entries[currentIndex + delta]?.url ?? null;
  } catch { return null; }
  finally { await session?.detach().catch(() => {}); }
}

async function navigateHistory(page, delta) {
  const target = await historyTarget(page, delta);
  const started = Date.now();
  const remaining = () => Math.max(1, DEFAULT_TIMEOUT - (Date.now() - started));
  const response = await runObservedNavigation(page, target, remaining, () => delta < 0 ? page.goBack() : page.goForward());
  const status = response?.status() ?? null;
  if (status === 407 || proxyRelay?.getLastFailure()) throw classifyProxyError(new Error("proxy failure"), status);
  const classification = response ? await navigationClassification(page, status, remaining()) : "";
  if (MANAGED_ROUTING && response && !classification) {
    const handoff = await assessManagedRestoration(page, status, { url: page.url() });
    if (handoff) return handoff;
  }
  return text(`${delta < 0 ? "back" : "forward"} to ${page.url()}${classification ? ` (status ${status}${classification})` : ""}`);
}

const text = (value) => ({ content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) }] });

function withDownloadTimeout(promise) {
  let timer;
  const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("browser download timed out")), DEFAULT_TIMEOUT); });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function readDownloadStream(download) {
  let stream, timer, timedOut = false;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => { timedOut = true; stream?.destroy(); reject(new Error("browser download timed out")); }, DEFAULT_TIMEOUT);
  });
  const read = (async () => {
    stream = await download.createReadStream();
    if (!stream) throw new Error("browser download has no stream");
    const chunks = [];
    let total = 0;
    for await (const chunk of stream) {
      total += chunk.length;
      if (total > MAX_DOWNLOAD_BYTES) { stream.destroy(); throw new Error("download exceeds maximum size"); }
      chunks.push(chunk);
    }
    return Buffer.concat(chunks, total);
  })();
  try { return await Promise.race([read, timeout]); }
  finally { clearTimeout(timer); if (timedOut) read.catch(() => {}); }
}

async function assertDestinationAvailable(destination) {
  try { await lstat(destination); throw new Error(`destination already exists: ${destination}`); }
  catch (err) { if (err?.code !== "ENOENT") throw err; }
}

async function validateAndWrite({ args, destination, bytes, contentType }) {
  contentType = String(contentType || "");
  if (!bytes.length) throw new Error("download is empty");
  if (bytes.length > MAX_DOWNLOAD_BYTES) throw new Error("download exceeds maximum size");
  if (typeof args.expected_content_type === "string" && !contentType.toLowerCase().includes(args.expected_content_type.toLowerCase())) {
    throw new Error(`download content type mismatch: ${contentType || "(missing)"}`);
  }
  if (Number.isFinite(args.min_bytes) && bytes.length < args.min_bytes) throw new Error(`download is smaller than ${args.min_bytes} bytes`);
  if (typeof args.signature_hex === "string") {
    const expected = args.signature_hex.replace(/\s+/g, "").toLowerCase();
    if (!/^[0-9a-f]*$/.test(expected) || !bytes.subarray(0, expected.length / 2).toString("hex").startsWith(expected)) {
      throw new Error("download signature mismatch");
    }
  }
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (typeof args.expected_sha256 === "string" && sha256 !== args.expected_sha256.toLowerCase()) throw new Error("download SHA-256 mismatch");
  await mkdir(path.dirname(destination), { recursive: true });
  await writeFile(destination, bytes, { flag: "wx" });
  return { sha256, bytes: bytes.length };
}

function classifyProxyError(error, status = null) {
  const relayFailure = proxyRelay?.getLastFailure();
  if (relayFailure?.kind === "proxy_auth" || status === 407) {
    return new Error("proxy authentication failed (HTTP 407); do not retry automatically or fall back to direct connection");
  }
  if (relayFailure?.kind === "proxy_connection") {
    return new Error(`proxy connection failed (${relayFailure.code}); do not retry automatically or fall back to direct connection`);
  }
  const sanitized = sanitizePoolProxyError(error, TASK_CONFIG);
  if (/ERR_PROXY_AUTH_UNSUPPORTED|proxy authentication/i.test(sanitized)) {
    return new Error("proxy authentication failed (HTTP 407); do not retry automatically or fall back to direct connection");
  }
  if (/ERR_PROXY_CONNECTION_FAILED|ERR_TUNNEL_CONNECTION_FAILED/i.test(sanitized)) {
    return new Error("proxy connection failed; do not retry automatically or fall back to direct connection");
  }
  return new Error(sanitized || "browser operation failed");
}

const HANDLERS = {
  async browser_takeover(args) {
    if (args.user_requested !== true || Object.keys(args).some(k => k !== "user_requested")) throw new Error("explicit user request required");
    if (TASK_CONFIG.executionMode !== "headed") throw new Error("manual takeover requires a task started in headed mode; no conversion is supported");
    if (humanControl || inspectionRequired) throw new Error("takeover unavailable until current handback inspection is complete");
    const page = activePage();
    if (!browser?.isConnected() || !context || page.isClosed()) throw new Error("task context unavailable");
    if (TASK_CONFIG.proxy) verifyTaskSessionOwner(CONFIG_DIR, TASK_CONFIG, proxySession?.generation, proxySession?.ownerId);
    humanControl = { browser, context, page, generation: proxySession?.generation };
    for (const frame of page.frames()) invalidateFrame(frame);
    frameIds.clear();
    return text({ status: "human_control", note: "Pause agent actions and end the turn; the user controls the existing page." });
  },
  async browser_handback(args) {
    if (args.user_confirmed !== true || Object.keys(args).some(k => k !== "user_confirmed")) throw new Error("explicit user-confirmed handback required");
    if (!humanControl) throw new Error("no human takeover is active");
    const owner = humanControl;
    if (browser !== owner.browser || context !== owner.context || !browser?.isConnected() || owner.page.isClosed() || pages[activeIndex] !== owner.page) throw new Error("original task page or context unavailable; close the task");
    if (TASK_CONFIG.proxy) verifyTaskSessionOwner(CONFIG_DIR, TASK_CONFIG, owner.generation, proxySession?.ownerId);
    for (const p of pages) for (const frame of p.frames()) invalidateFrame(frame);
    for (const p of pages) backgroundAccessFailures.delete(p);
    frameIds.clear();
    consoleMessages.length = 0;
    verifiedOrigins.clear();
    originHealthResults.clear();
    bindingRevision++;
    humanControl = null;
    inspectionRequired = true;
    handbackPage = owner.page;
    return text({ status: "inspection_required", note: "Inspect the original page before further actions." });
  },
  async browser_challenge_inspect() {
    const page = activePage();
    const status = navigationStatuses.get(page);
    if (status === undefined || status >= 400 || !/^https?:\/\//i.test(page.url())) return text({ status: "unsupported", reason: "navigation_denied_or_unverified" });
    try {
      const site = TASK_CONFIG.captcha?.policy?.sites.find(site => site.origin === new URL(page.url()).origin);
      const result = await inspectCaptchaCandidate({ page, challenge: site?.challenge, timeoutMs: MAX_WAIT_MS, signal: activeRequest?.signal });
      if (result.status === 'candidate') {
        result.solve_available = Boolean(site && TASK_CONFIG.executionMode !== 'external-cdp' && !captchaProxyReason(result.type));
      }
      return text(result);
    } catch { return text({ status: "unsupported", reason: "inspection_interrupted" }); }
  },
  async browser_challenge_solve(args) {
    if (args.authorize_paid !== true || !Number.isFinite(args.max_cost_usd) || args.max_cost_usd <= 0 || !Number.isSafeInteger(args.max_tasks) || args.max_tasks < 1) return text({ status: "not_submitted", reason: "explicit_authorization_and_limits_required" });
    const config = TASK_CONFIG.captcha, policy = config?.policy;
    if (!policy) return text({ status: "not_submitted", reason: config ? "budget_enforcement_unavailable" : "disabled" });
    if (TASK_CONFIG.executionMode === 'external-cdp') return text({ status: 'not_submitted', reason: 'unowned_context' });
    if (Math.floor(args.max_cost_usd * 1000000) < policy.estimateMicros) return text({ status: "not_submitted", reason: "limit_too_low" });
    let page, site, status;
    try {
      page = activePage(); status = navigationStatuses.get(page);
      site = policy.sites.find(s => s.origin === new URL(page.url()).origin);
    } catch {}
    if (!page || !site || !Number.isInteger(status) || status < 200 || status >= 400) return text({ status: "not_submitted", reason: "origin_or_document_not_approved" });
    const ownerContext = context, ownerPage = page, proxyGeneration = proxySession?.generation;
    const getBinding = () => {
      if (context !== ownerContext || pages[activeIndex] !== ownerPage) return 'invalid';
       if (TASK_CONFIG.proxy) {
         try { verifyTaskSessionOwner(CONFIG_DIR, TASK_CONFIG, proxyGeneration, proxySession?.ownerId); }
        catch { return 'invalid'; }
      }
      return String(bindingRevision);
    };
    if (getBinding() === 'invalid') return text({ status: 'not_submitted', reason: 'binding_unavailable' });
    let id;
    try {
      const lifecycle = await inspectCaptchaLifecycle({ page, context: ownerContext, getBinding, navigationStatus: status, acceptSelector: site.acceptSelector, challenge: site.challenge, timeoutMs: Math.min(config.timeoutMs, MAX_WAIT_MS), signal: activeRequest?.signal });
      const proxyReason = captchaProxyReason(lifecycle.type);
      if (proxyReason) {
        await lifecycle.cancel();
        return text({ status: 'not_submitted', reason: proxyReason, outcome: 'not-submitted' });
      }
      const result = await lifecycle.solve({
        authorizePaid: true, maxCostUsd: args.max_cost_usd, maxTasks: args.max_tasks,
        signal: activeRequest?.signal,
        authorize: async () => true,
        createProvider: task => {
          protectCaptchaValue(task);
          const spec = CAPTCHA_TYPES[task.type];
          let proxy;
          if (TASK_CONFIG.proxy && spec.proxy !== 'none') {
            if (!config.proxyMode) throw new Error('proxy disclosure policy required');
            if (config.proxyMode === 'browser') {
              if (!getCaptchaProxy) throw new Error('pinned proxy unavailable');
              proxy = getCaptchaProxy();
              protectCaptchaValue(proxy);
            }
          }
          id = createHash('sha256').update(JSON.stringify([page.url(), task, proxySession?.generation])).digest('hex');
          return createCaptchaTask(config, task, { proxy });
        },
        reserve: ({ signal }) => reserveBudget(policy.ledgerDir, { id, estimate: policy.estimateMicros, dailyTasks: policy.dailyTasks, lifetimeTasks: policy.lifetimeTasks, dailyMicros: policy.dailyMicros, lifetimeMicros: policy.lifetimeMicros, signal }),
        onReceipt: async cost => { if (cost !== null && !await settleBudget(policy.ledgerDir, id, cost)) throw new Error('accounting unavailable'); },
        protectToken: protectOutput,
      });
      return text(result);
    } catch { return text({ status: 'not_submitted', reason: 'unsupported_or_interrupted', outcome: 'not-submitted' }); }
  },
  async browser_status() {
    pruneDenialCache();
    if (humanControl || inspectionRequired) return text({ runtime: SERVER_INFO.name, mode: TASK_CONFIG.executionMode, control: humanControl ? "human" : "inspection_required", contextOpen: Boolean(context && browser?.isConnected()), pageOpen: Boolean((humanControl?.page || handbackPage) && !(humanControl?.page || handbackPage).isClosed()) });
    const page = pages[activeIndex];
    const pageOpen = Boolean(page && !page.isClosed());
    let origin = null;
    if (pageOpen) { try { origin = new URL(page.url()).origin; } catch {} }
    let proxyStatus = { enabled: false };
    if (TASK_CONFIG.proxy) {
      let currentView = null;
      if (!proxySession && CONFIG_DIR) {
        try { currentView = getSessionAuthRecords(CONFIG_DIR, TASK_CONFIG.proxy.session); } catch {}
      }
      proxyStatus = {
        enabled: true,
        session: proxySession?.session ?? TASK_CONFIG.proxy.session,
        generation: proxySession?.generation ?? currentView?.generation ?? null,
        proxyId: proxySession?.proxyId ?? currentView?.proxyId ?? null,
        routing: "configured",
      };
    }
    return text({
      runtime: SERVER_INFO.name,
      version: SERVER_INFO.version,
      ...(MANAGED_ROUTING ? {
        role: managedRole,
        ownership: "managed",
        visible: false,
        authentication: {
          loaded: Boolean(managedAuthentication && context),
          referenceMatch: managedRestoration?.state ?? "not_checked",
          generation: managedAuthentication?.generation ?? null,
          accountVerified: Boolean(origin && verifiedOrigins.has(origin)),
        },
        routing: { reason: managedTransition.reason, nextAction: managedTransition.nextAction },
        fallback: { active: managedRole === "authenticated-task-fallback", sessionBound: true, authenticationBound: true },
        ...(managedUnknownAction ? { actionOutcomeUnknown: true } : {}),
      } : {}),
      ...(context && resolvedRuntime ? resolvedRuntime : browserRuntimeInfo(TASK_CONFIG)),
      proxy: proxyStatus,
      mode: TASK_CONFIG.executionMode || "headless",
      virtualDisplay: TASK_CONFIG.executionMode === "virtual-display" ? process.env.DISPLAY : null,
      launchOptions: browserLaunchOptions(TASK_CONFIG),
      browserInstall: await (async () => {
        try {
          const engine = chromium || (await import("playwright")).chromium;
          return bundledBrowserInstall(engine, TASK_CONFIG);
        } catch {
          return null;
        }
      })(),
      browserVersion: browser?.version() ?? null,
      contextOpen: Boolean(context),
      ...(lastDenial ? { lastDenial } : {}),
      ...(pageOpen && backgroundAccessFailures.get(page)?.length
        ? { backgroundAccessFailures: backgroundAccessFailures.get(page) } : {}),
      ...(takeoverLost ? { control: "session_lost" } : {}),
      ...(recoveryRequired ? { recovery: "explicit_navigation_required" } : {}),
      pageOpen,
      humanize: SESSION_CONFIG.humanize,
      ...(inspectionRequired ? { control: "inspection_required" } : {}),
      url: pageOpen ? page.url() : null,
      hydratedAuthentication: Boolean(origin && verifiedOrigins.has(origin)),
      authenticationVerification: origin && hydratedOrigins.has(origin)
        ? (verifiedOrigins.has(origin) ? "verified" : "pending") : "none",
      ...(() => {
        const healthOrigin = origin && (originHealthContexts.has(origin) || originHealthResults.has(origin))
          ? origin
          : (hydratedOrigins.size === 1 ? [...hydratedOrigins.keys()][0] : null);
        const healthCtx = healthOrigin ? originHealthContexts.get(healthOrigin) : null;
        const healthRes = healthOrigin ? originHealthResults.get(healthOrigin) : null;
        if (!healthCtx && !healthRes) return {};
        return {
          sessionHealth: {
            status: healthRes?.status ?? "unverified",
            checkUrl: healthCtx?.checkUrl ?? null,
            ...(healthRes ? {
              reason: healthRes.reason,
              matchedHealthySelectors: healthRes.live.matchedHealthySelectors,
              matchedUnhealthySelectors: healthRes.live.matchedUnhealthySelectors,
            } : {}),
          },
        };
      })(),
    });
  },
  async browser_session_health(args = {}) {
    if (args.origin !== undefined && typeof args.origin !== "string") throw new Error("origin must be a string");
    if (args.navigate_to_check_url !== undefined && typeof args.navigate_to_check_url !== "boolean") {
      throw new Error("navigate_to_check_url must be boolean");
    }
    if (args.include_snapshots !== undefined && typeof args.include_snapshots !== "boolean") {
      throw new Error("include_snapshots must be boolean");
    }
    const navigateToCheckUrl = Boolean(args.navigate_to_check_url);
    const includeSnapshots = args.include_snapshots === true;
    const origin = resolveTargetHealthOrigin(args.origin);
    if (!origin) {
      return text({ status: "no_saved_state", reason: "no open page origin or saved authentication state found" });
    }
    const saved = resolveSavedHealthForOrigin(origin);
    if (!saved) {
      return text({ status: "no_saved_state", origin, reason: "no saved authentication state matches this origin" });
    }
    if (!saved.health) {
      const page = pages[activeIndex];
      const pageOpen = Boolean(page && !page.isClosed());
      if (saved.verification?.selector && pageOpen) {
        const sameOrigin = new URL(page.url()).origin === origin;
        const denied = [401, 403].includes(navigationStatuses.get(page));
        let visible = false;
        if (sameOrigin && !denied) {
          try { visible = await page.locator(saved.verification.selector).first().isVisible(); } catch {}
        }
        if (!visible) verifiedOrigins.delete(origin);
        return text({
          status: visible ? "healthy" : "unhealthy",
          origin,
          hasHealthContext: false,
          hasVerificationSelector: true,
          reason: !sameOrigin ? "active page is outside the saved authentication origin"
            : denied ? "active page returned access denial"
            : visible ? "matched verification selector" : "verification selector is not visible",
        });
      }
      return text({
        status: "no_health_context",
        origin,
        hasHealthContext: false,
        hasVerificationSelector: Boolean(saved.verification?.selector),
        reason: "saved state has no captured before/after DOM health context; complete a new login capture to enable DOM health checks",
      });
    }

    const health = saved.health;
    originHealthContexts.set(origin, health);

    let page = pages[activeIndex];
    let httpStatus = page && !page.isClosed() ? (navigationStatuses.get(page) ?? null) : null;
    let challengeDetected = false;

    if (navigateToCheckUrl) {
      const budget = args.timeout !== undefined ? boundedWaitMs(args.timeout) : DEFAULT_TIMEOUT;
      if (MANAGED_ROUTING) await prepareManagedNavigation({ url: health.checkUrl });
      await ensureContext();
      recoveryRequired = false;
      await maybeHydrate(health.checkUrl);
      page = await ensureActivePage();
      const started = Date.now();
      const remaining = () => Math.max(1, budget - (Date.now() - started));
      const resp = await runObservedNavigation(page, health.checkUrl, remaining, () =>
        page.goto(health.checkUrl, { waitUntil: "domcontentloaded", timeout: remaining() }),
      );
      httpStatus = resp ? resp.status() : null;
      if (httpStatus === 407 || proxyRelay?.getLastFailure()) {
        throw classifyProxyError(new Error("proxy failure"), httpStatus);
      }
      const classification = await navigationClassification(page, httpStatus, remaining());
      if (/challenge detected/i.test(classification)) challengeDetected = true;
    } else if (!page || page.isClosed()) {
      return text({
        status: "not_open",
        origin,
        checkUrl: health.checkUrl,
        loginUrl: health.loginUrl,
        sameUrlComparison: health.sameUrlComparison,
        signals: health.signals,
        ...(includeSnapshots ? { before: health.before, after: health.after } : {}),
        guidance: "Navigate to checkUrl or call browser_session_health with navigate_to_check_url: true to run a live check.",
      });
    }

    let assessment = await evaluatePageHealth(page, health, {
      httpStatus,
      approvedOrigins: saved.origins,
    });
    if (challengeDetected && assessment.status !== "unhealthy") {
      assessment = {
        ...assessment,
        status: "unhealthy",
        reason: "managed challenge detected on checkUrl; do not retry automatically",
      };
    }
    originHealthResults.set(origin, assessment);
    if (MANAGED_ROUTING && !challengeDetected) {
      const handoff = await assessManagedRestoration(page, httpStatus, { url: page.url() });
      if (handoff) return handoff;
    }
    if (hydratedOrigins.has(origin)) {
      if (assessment.status === "unhealthy") verifiedOrigins.delete(origin);
    }
    return text({
      status: assessment.status,
      reason: assessment.reason,
      origin,
      checkUrl: health.checkUrl,
      loginUrl: health.loginUrl,
      sameUrlComparison: health.sameUrlComparison,
      live: assessment.live,
      signals: health.signals,
      ...(includeSnapshots ? { before: health.before, after: health.after } : {}),
    });
  },
  async browser_navigate(args) {
    if (typeof args.url !== "string") throw new Error("url is required");
    const waitUntil = args.wait_until === undefined ? "load" : args.wait_until;
    if (!WAIT_UNTIL_ENUM.includes(waitUntil)) throw new Error("invalid wait_until");
    if (args.ready_selector !== undefined && (typeof args.ready_selector !== "string" || !args.ready_selector.trim())) throw new Error("ready_selector must be nonempty text");
    const budget = args.timeout !== undefined || args.ready_selector !== undefined ? boundedWaitMs(args.timeout) : DEFAULT_TIMEOUT;
    await prepareManagedNavigation(args);
    await ensureContext();
    recoveryRequired = false;
    const hydration = await maybeHydrate(args.url);
    const page = await ensureActivePage();
    const started = Date.now();
    const remaining = () => Math.max(1, budget - (Date.now() - started));
    const resp = await runObservedNavigation(page, args.url, remaining, () => page.goto(args.url, { waitUntil, timeout: budget }));
    const status = resp ? resp.status() : null;
    if (status === 407 || proxyRelay?.getLastFailure()) {
      throw classifyProxyError(new Error("proxy failure"), status);
    }
    let classification = await navigationClassification(page, status, remaining());
    if (!classification && args.ready_selector !== undefined) {
      try { await page.locator(args.ready_selector).first().waitFor({ state: "visible", timeout: remaining() }); }
      catch (error) {
        if (proxyRelay?.getLastFailure()) throw classifyProxyError(error, status);
        classification = await navigationClassification(page, status, remaining());
        if (!classification) {
          if (error?.name !== "TimeoutError") throw error;
          throw new Error(`navigation readiness wait expired after ${budget}ms; the page remains open`);
        }
      }
    }
    if (!classification) {
      if (MANAGED_ROUTING) {
        const handoff = await assessManagedRestoration(page, status, args);
        if (handoff) return handoff;
      } else await verifyHydratedAccount(page, hydration);
    }
    if (resolveHumanize(args.humanize)) await applyNavigationDelay(remaining());
    let authNote = "";
    if (["user-confirmed", "independent-restoration"].includes(hydration?.method)) {
      const assessment = originHealthResults.get(hydration.origin);
      if (!assessment) {
        authNote = "; user-confirmed state loaded: verify account or requested task access in this context before claiming login success";
      } else if (assessment.status === "healthy") {
        authNote = `; session health matched authenticated reference (${assessment.reason})`;
      } else if (assessment.status === "unhealthy") {
        authNote = `; session health warning: unhealthy (${assessment.reason})`;
      } else {
        authNote = `; user-confirmed state loaded (session health inconclusive: ${assessment.reason})`;
      }
    }
    const routeNote = MANAGED_ROUTING ? `; role: ${managedRole}; ${managedTransition.reason}; next: ${managedTransition.nextAction}` : "";
    return text(`navigated to ${page.url()} (status ${status ?? "n/a"}${classification})${authNote}${routeNote}`);
  },
  async browser_navigate_back() {
    return navigateHistory(activePage(), -1);
  },
  async browser_forward() {
    return navigateHistory(activePage(), 1);
  },
  async browser_reload(args = {}) {
    const waitUntil = args.wait_until === undefined ? "load" : args.wait_until;
    if (!WAIT_UNTIL_ENUM.includes(waitUntil)) throw new Error("invalid wait_until");
    const budget = args.timeout !== undefined ? boundedWaitMs(args.timeout) : DEFAULT_TIMEOUT;
    const page = activePage();
    const started = Date.now();
    const remaining = () => Math.max(1, budget - (Date.now() - started));
    await page.waitForLoadState("networkidle", { timeout: Math.min(2000, remaining()) }).catch(() => {});
    const resp = await runObservedNavigation(page, page.url(), remaining, () => page.reload({ waitUntil, timeout: remaining() }));
    const status = resp ? resp.status() : null;
    if (status === 407 || proxyRelay?.getLastFailure()) {
      throw classifyProxyError(new Error("proxy failure"), status);
    }
    const classification = await navigationClassification(page, status, remaining());
    if (MANAGED_ROUTING && !classification) {
      const handoff = await assessManagedRestoration(page, status, { url: page.url() });
      if (handoff) return handoff;
    }
    return text(`reloaded ${page.url()} (status ${status ?? "n/a"}${classification})`);
  },
  async browser_snapshot(args) {
    const page = activePage();
    const cap = Number.isFinite(args.max_chars) ? args.max_chars : 4000;
    const frame = targetFrame(page, args);
    const body = await frame.evaluate(() => document.body ? document.body.innerText : "");
    return text(`# ${await frame.title()}\nURL: ${frame.url()}\n\n${body.slice(0, cap)}`);
  },
  async browser_markdown(args) {
    const page = activePage();
    const cap = Number.isFinite(args.max_chars) ? args.max_chars : 4000;
    const md = await page.evaluate(() => {
      const parts = [];
      for (const el of document.querySelectorAll("h1,h2,h3,p,li,a")) {
        const t = (el.innerText || "").trim();
        if (!t) continue;
        const tag = el.tagName.toLowerCase();
        parts.push(tag === "h1" ? `# ${t}` : tag === "h2" ? `## ${t}` : tag === "h3" ? `### ${t}` : tag === "li" ? `- ${t}` : tag === "a" ? `[${t}](${el.getAttribute("href") || ""})` : t);
      }
      return parts.join("\n");
    });
    return text(md.slice(0, cap));
  },
  async browser_interactive_elements(args) {
    const list = await tagInteractive(activePage(), args.limit, args);
    return text(list.map((e) => `${e.ref} <${e.tag}${e.type ? ` type=${e.type}` : ""}> ${e.text}${e.disabled ? " [disabled]" : ""}`).join("\n") || "(none)");
  },
  async browser_frames() {
    const page = activePage();
    return text(page.frames().slice(0, 100).map(frame => {
      let origin = null;
      try { origin = new URL(frame.url()).origin; } catch {}
      return { id: frameId(frame), parent: frame.parentFrame() ? frameId(frame.parentFrame()) : null, name: frame.name().slice(0, 100), origin, main: frame === page.mainFrame() };
    }));
  },
  async browser_links(args) {
    const page = activePage();
    const limit = Number.isFinite(args.limit) ? args.limit : 100;
    const links = await page.evaluate((cap) => Array.from(document.querySelectorAll("a[href]")).slice(0, cap).map((a) => ({ text: (a.innerText || "").trim().slice(0, 120), href: a.href })), limit);
    return text(links.map((l) => `${l.text} -> ${l.href}`).join("\n") || "(no links)");
  },
  async browser_click(args) {
    const page = activePage();
    const locator = await verifiedLocator(page, args);
    if (args.expect) {
      validateExpectation(args.expect);
      const timeout = boundedWaitMs(args.timeout);
      const started = Date.now();
      await assertActionable(locator, "click", timeout);
      const entry = args.ref ? references.get(args.ref) : null;
      if (entry && !(await locator.evaluate((el, original) => el === original, entry.handle))) throw new Error("reference target changed; inspect the page again");
      const frame = entry?.frame ?? targetFrame(page, args);
      const result = await observeChange(page, frame, args.expect, Math.max(1, timeout - (Date.now() - started)), activeRequest?.signal, async remaining => {
        if (resolveHumanize(args.humanize)) await humanClick(locator, page, { timeout: remaining });
        else await locator.click({ timeout: remaining });
      });
      return text({ actionId: randomUUID(), dispatch: result.status === "not_attempted" ? "not_attempted" : result.reason === "action_interrupted" ? "unknown" : "completed", ...result, elapsedMs: Date.now() - started });
    }
    await assertActionable(locator, "click");
    const entry = args.ref ? references.get(args.ref) : null;
    if (entry && !(await locator.evaluate((el, original) => el === original, entry.handle))) throw new Error("reference target changed; inspect the page again");
    if (resolveHumanize(args.humanize)) await humanClick(locator, page, { timeout: DEFAULT_TIMEOUT });
    else await locator.click({ timeout: DEFAULT_TIMEOUT });
    return text(`clicked at ${page.url()}`);
  },
  async browser_fill(args) {
    if (typeof args.value !== "string") throw new Error("value is required");
    const page = activePage();
    await fillAndVerify(await verifiedLocator(page, args), args.value);
    return text(`filled and verified at ${page.url()}`);
  },
  async browser_type(args) {
    if (typeof args.text !== "string") throw new Error("text is required");
    const delay = args.delay_ms === undefined ? 0 : args.delay_ms;
    if (!Number.isFinite(delay) || delay < 0 || delay > 1000) throw new Error("delay_ms must be from 0 to 1000 milliseconds");
    const page = activePage();
    const locator = await verifiedLocator(page, args);
    if (resolveHumanize(args.humanize) && args.delay_ms === undefined) {
      const deadline = performance.now() + MAX_WAIT_MS;
      await assertActionable(locator, "type", MAX_WAIT_MS);
      const remaining = deadline - performance.now();
      if (remaining <= 0) throw new Error("typing deadline expired; inspect the field before retrying");
      await humanType(locator, args.text, { timeout: remaining });
    } else {
      await assertActionable(locator, "type");
      await locator.pressSequentially(args.text, { delay, timeout: DEFAULT_TIMEOUT });
    }
    return text(`typed at ${page.url()}`);
  },
  async browser_fill_form(args) {
    if (!Array.isArray(args.fields)) throw new Error("fields array is required");
    if (args.expect) {
      validateExpectation(args.expect);
      if (!args.submit_ref && !args.submit_selector) throw new Error("expect requires a submit control");
    }
    const page = activePage();
    for (const field of args.fields) {
      const loc = await verifiedLocator(page, { ...field, frame: field.frame ?? args.frame });
      const type = field.type || "text";
      if (type === "check" || type === "uncheck" || type === "select") {
        await assertActionable(loc, "fill");
        if (type === "check") await loc.check({ timeout: DEFAULT_TIMEOUT });
        else if (type === "uncheck") await loc.uncheck({ timeout: DEFAULT_TIMEOUT });
        else await loc.selectOption(field.value, { timeout: DEFAULT_TIMEOUT });
      } else await fillAndVerify(loc, String(field.value ?? ""));
    }
    if (args.submit_ref || args.submit_selector) {
      const submit = await verifiedLocator(page, { ref: args.submit_ref, selector: args.submit_selector, frame: args.frame });
      await assertActionable(submit, "submit");
      if (args.expect) {
        const frame = args.submit_ref ? references.get(args.submit_ref).frame : targetFrame(page, args);
        const started = Date.now();
        const result = await observeChange(page, frame, args.expect, boundedWaitMs(args.timeout), activeRequest?.signal, remaining => submit.click({ timeout: remaining }));
        return text({ actionId: randomUUID(), dispatch: result.status === "not_attempted" ? "not_attempted" : result.reason === "action_interrupted" ? "unknown" : "completed", ...result, elapsedMs: Date.now() - started, fieldsFilled: args.fields.length });
      }
      await submit.click({ timeout: DEFAULT_TIMEOUT });
    }
    return text(`filled ${args.fields.length} field(s)${args.submit_ref || args.submit_selector ? " and clicked submit control" : ""} at ${page.url()}`);
  },
  async browser_select_option(args) {
    const page = activePage();
    const locator = await verifiedLocator(page, args);
    await assertActionable(locator, "select");
    await locator.selectOption(args.value, { timeout: DEFAULT_TIMEOUT });
    return text(`selected at ${page.url()}`);
  },
  async browser_press_key(args) {
    const page = activePage();
    if (args.selector) await targetFrame(page, args).locator(args.selector).first().press(args.key, { timeout: DEFAULT_TIMEOUT });
    else await page.keyboard.press(args.key);
    return text(`pressed ${args.key}`);
  },
  async browser_get_attribute(args) {
    const value = await (await verifiedLocator(activePage(), args)).getAttribute(args.attribute, { timeout: DEFAULT_TIMEOUT });
    return text(value ?? "");
  },
  async browser_count(args) {
    return text(String(await targetFrame(activePage(), args).locator(args.selector).count()));
  },
  async browser_search(args) {
    const page = activePage();
    const limit = Number.isFinite(args.limit) ? args.limit : 10;
    const matches = await page.evaluate(({ query, cap }) => {
      const body = document.body ? document.body.innerText : "";
      const out = [];
      let from = 0;
      while (out.length < cap) {
        const idx = body.indexOf(query, from);
        if (idx === -1) break;
        out.push(body.slice(Math.max(0, idx - 40), idx + query.length + 40));
        from = idx + query.length;
      }
      return out;
    }, { query: args.query, cap: limit });
    return text(matches.length ? matches.map((m, i) => `${i + 1}. ...${m}...`).join("\n") : "(no matches)");
  },
  async browser_extract(args) {
    if (args.root !== undefined || args.fields !== undefined) {
      if (typeof args.root !== "string" || !args.root.trim() || !args.fields || typeof args.fields !== "object" || Array.isArray(args.fields)) throw new Error("root and fields are required");
      const entries = Object.entries(args.fields);
      if (!entries.length || entries.length > 30 || entries.some(([key, spec]) => !key || key.length > 100 || !spec || typeof spec !== "object" || typeof spec.selector !== "string" || !spec.selector || (spec.attribute !== undefined && (typeof spec.attribute !== "string" || !/^(href|src|title|alt|aria-[\w-]+|data-[\w-]+)$/.test(spec.attribute))))) throw new Error("invalid extraction fields");
      const limit = args.limit === undefined ? 30 : args.limit;
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error("record limit must be 1 to 100");
      const result = await targetFrame(activePage(), args).evaluate(({ root, fields, limit }) => {
        const roots = Array.from(document.querySelectorAll(root));
        const records = roots.slice(0, limit).map(node => {
          const record = Object.create(null);
          for (const [key, spec] of Object.entries(fields)) {
            const el = node.querySelector(spec.selector);
            if (!el || el.matches('input,textarea,select,[contenteditable]') || !el.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true })) { record[key] = null; continue; }
            const value = spec.attribute ? (spec.attribute === "href" && el instanceof HTMLAnchorElement ? el.href : el.getAttribute(spec.attribute)) : el.innerText;
            record[key] = value == null ? null : value.trim().slice(0, 1000);
          }
          return record;
        });
        return { records, truncated: roots.length > limit };
      }, { root: args.root, fields: args.fields, limit });
      while (JSON.stringify(result).length > 100000 && result.records.length) { result.records.pop(); result.truncated = true; }
      return text(result);
    }
    if (!args.schema || typeof args.schema !== "object") throw new Error("schema object is required");
    const result = await targetFrame(activePage(), args).evaluate((schema) => {
      const out = {};
      for (const [field, spec] of Object.entries(schema)) {
        const list = field.endsWith("[]");
        const key = list ? field.slice(0, -2) : field;
        const [sel, attr] = String(spec).split("@");
        const read = (el) => (attr ? el.getAttribute(attr) : el.innerText || "").trim();
        if (list) out[key] = Array.from(document.querySelectorAll(sel)).map(read);
        else { const el = document.querySelector(sel); out[key] = el ? read(el) : null; }
      }
      return out;
    }, args.schema);
    return text(result);
  },
  async browser_evaluate(args) {
    if (typeof args.expression !== "string") throw new Error("expression is required");
    if (hydratedOrigins.size) throw new Error("browser_evaluate is unavailable while saved authentication state is loaded");
    let value;
    try { value = await activePage().evaluate(args.expression); }
    catch (err) { value = `evaluate error: ${err instanceof Error ? err.message : String(err)}`; }
    return text(value === undefined ? "undefined" : value);
  },
  async browser_console_messages() {
    return text(consoleMessages.join("\n") || "(no console messages)");
  },
  async browser_scroll(args) {
    const dir = args.direction || "down";
    const amount = Number.isFinite(args.amount) ? args.amount : undefined;
    if (!["up", "down", "top", "bottom"].includes(dir)) throw new Error("invalid scroll direction");
    const page = activePage();
    const frame = targetFrame(page, args);
    const scroll = () => frame.evaluate(({ dir, amount, selector }) => {
      const target = selector ? document.querySelector(selector) : window;
      if (!target) throw new Error("scroll target not found");
      const by = amount || (target === window ? window.innerHeight : 400);
      if (dir === "top") (target === window ? window.scrollTo(0, 0) : (target.scrollTop = 0));
      else if (dir === "bottom") (target === window ? window.scrollTo(0, document.body.scrollHeight) : (target.scrollTop = target.scrollHeight));
      else if (target === window) window.scrollBy(dir === "up" ? -by : by, 0) || window.scrollBy(0, dir === "up" ? -by : by);
      else target.scrollTop += dir === "up" ? -by : by;
    }, { dir, amount, selector: args.selector });
    if (args.expect) {
      const started = Date.now();
      const result = await observeChange(page, frame, args.expect, boundedWaitMs(args.timeout), activeRequest?.signal, scroll);
      return text({ actionId: randomUUID(), dispatch: result.status === "not_attempted" ? "not_attempted" : result.reason === "action_interrupted" ? "unknown" : "completed", ...result, elapsedMs: Date.now() - started });
    }
    await scroll();
    return text(`scrolled ${dir}`);
  },
  async browser_wait_for(args) {
    const page = activePage();
    const timeout = boundedWaitMs(args.timeout);
    try { await targetFrame(page, args).locator(args.selector).first().waitFor({ state: "attached", timeout }); }
    catch (error) {
      if (error?.name === "TimeoutError") throw new Error(`bounded wait expired after ${timeout}ms at ${page.url()}`);
      throw error;
    }
    return text(`found ${args.selector} at ${page.url()}`);
  },
  async browser_wait_for_text(args) {
    const page = activePage();
    const timeout = boundedWaitMs(args.timeout);
    try { await targetFrame(page, args).getByText(args.text, { exact: false }).first().waitFor({ state: "visible", timeout }); }
    catch (error) {
      if (error?.name === "TimeoutError") throw new Error(`bounded wait expired after ${timeout}ms at ${page.url()}`);
      throw error;
    }
    return text(`text appeared: ${args.text} at ${page.url()}`);
  },
  async browser_wait_for_change(args) {
    const page = activePage();
    const started = Date.now();
    const result = await observeChange(page, targetFrame(page, args), args.expect, boundedWaitMs(args.timeout), activeRequest?.signal);
    return text({ ...result, elapsedMs: Date.now() - started });
  },
  async browser_screenshot(args) {
    if (typeof args.path !== "string") throw new Error("path is required");
    await activePage().screenshot({ path: args.path, fullPage: Boolean(args.full_page) });
    return text(`screenshot saved to ${path.resolve(args.path)}`);
  },
  async browser_upload_image(args) {
    const deadline = Date.now() + MAX_WAIT_MS;
    const remaining = () => {
      const ms = deadline - Date.now();
      if (ms <= 0) throw new Error("upload timed out; inspect the page before retrying");
      return ms;
    };
    const page = activePage();
    const payload = await readUploadImage(args.path);
    const locator = await verifiedLocator(page, args);
    await assertActionable(locator, "upload", remaining());
    const direct = await locator.evaluate(el => el instanceof HTMLInputElement && el.type === "file");
    const input = direct ? await locator.elementHandle({ timeout: remaining() }) : (await clickForEvent(page, locator, "filechooser", remaining())).element();
    try {
      const allowed = await input.evaluate(el => el instanceof HTMLInputElement && el.type === "file" &&
        !el.matches(":disabled") && el.getAttribute("aria-disabled") !== "true" &&
        !el.hasAttribute("data-visually-disabled") && !el.closest("[inert]"));
      if (!allowed) throw new Error("upload chooser target is disabled or not a file input");
      await input.setInputFiles(payload, { timeout: remaining() });
      const selected = await input.evaluate(el => Array.from(el.files || [], file => ({ name: file.name, size: file.size, type: file.type })));
      if (selected.length !== 1 || selected[0].name !== payload.name || selected[0].size !== payload.buffer.length || selected[0].type !== payload.mimeType) {
        throw new Error("attachment selection could not be verified; inspect the page before retrying");
      }
      return text({ status: "attached", name: payload.name, bytes: payload.buffer.length, contentType: payload.mimeType, sha256: createHash("sha256").update(payload.buffer).digest("hex") });
    } finally { await input?.dispose(); }
  },
  async browser_download(args) {
    if (typeof args.path !== "string" || (typeof args.url !== "string" && typeof args.selector !== "string" && typeof args.ref !== "string")) {
      throw new Error("path and either url, ref, or selector are required");
    }
    const destination = path.resolve(args.path);
    await assertDestinationAvailable(destination);
    const page = activePage();
    let bytes, contentType = "";
    if (typeof args.selector === "string" || typeof args.ref === "string") {
      const locator = await verifiedLocator(page, args);
      await assertActionable(locator, "download", MAX_WAIT_MS);
      const responses = [];
      const recordResponse = (response) => responses.push(response);
      page.on("response", recordResponse);
      try {
        const download = await clickForEvent(page, locator, "download", MAX_WAIT_MS);
        const failure = await withDownloadTimeout(download.failure());
        if (failure) throw new Error(`browser download failed: ${failure}`);
        const response = responses.find((candidate) => candidate.url() === download.url());
        contentType = response?.headers()["content-type"]?.toLowerCase() || "";
        bytes = await readDownloadStream(download);
      } finally { page.off("response", recordResponse); }
    } else {
      const fetched = await page.evaluate(async ({ url, timeoutMs, maxBytes }) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeoutMs);
        const response = await fetch(url, { credentials: "include", signal: controller.signal });
        const declared = Number(response.headers.get("content-length"));
        if (Number.isFinite(declared) && declared > maxBytes) throw new Error("download exceeds maximum size");
        const reader = response.body?.getReader();
        if (!reader) throw new Error("download response has no body");
        const chunks = [];
        let total = 0;
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > maxBytes) throw new Error("download exceeds maximum size");
            chunks.push(value);
          }
        } finally { clearTimeout(timer); }
        const bytes = new Uint8Array(total);
        let offset = 0;
        for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
        let binary = "";
        for (const byte of bytes) binary += String.fromCharCode(byte);
        return { status: response.status, contentType: response.headers.get("content-type") || "", data: btoa(binary) };
      }, { url: args.url, timeoutMs: DEFAULT_TIMEOUT, maxBytes: MAX_DOWNLOAD_BYTES });
      if (fetched.status < 200 || fetched.status >= 300) throw new Error(`download request failed with status ${fetched.status}`);
      bytes = Buffer.from(fetched.data, "base64");
      contentType = fetched.contentType.toLowerCase();
    }
    const saved = await validateAndWrite({ args, destination, bytes, contentType });
    return text(`download saved to ${destination} (${saved.bytes} bytes, sha256 ${saved.sha256})`);
  },
  async browser_save_media(args) {
    if (typeof args.path !== "string") throw new Error("path is required");
    const destination = path.resolve(args.path);
    await assertDestinationAvailable(destination);
    const page = activePage();
    const locator = await verifiedLocator(page, args);
    await locator.waitFor({ state: "visible", timeout: DEFAULT_TIMEOUT });
    const media = await locator.evaluate(async (element, maxPixels) => {
      const assertPixelLimit = (width, height) => {
        if (height > 0 && width > Math.floor(maxPixels / height)) throw new Error(`media exceeds pixel limit of ${maxPixels}`);
      };
      if (element instanceof HTMLImageElement) {
        if (!element.complete || !element.naturalWidth) await element.decode();
        if (!element.naturalWidth || !element.naturalHeight) throw new Error("image has no decoded pixels");
        assertPixelLimit(element.naturalWidth, element.naturalHeight);
        const canvas = document.createElement("canvas");
        canvas.width = element.naturalWidth;
        canvas.height = element.naturalHeight;
        try {
          canvas.getContext("2d").drawImage(element, 0, 0);
          return { kind: "pixels", data: canvas.toDataURL("image/png"), width: canvas.width, height: canvas.height };
        } catch {
          const rect = element.getBoundingClientRect();
          return { kind: "screenshot", width: Math.round(rect.width), height: Math.round(rect.height) };
        }
      }
      if (element instanceof HTMLCanvasElement) {
        if (!element.width || !element.height) throw new Error("canvas has no pixels");
        assertPixelLimit(element.width, element.height);
        try {
          return { kind: "pixels", data: element.toDataURL("image/png"), width: element.width, height: element.height };
        } catch {
          const rect = element.getBoundingClientRect();
          return { kind: "screenshot", width: Math.round(rect.width), height: Math.round(rect.height) };
        }
      }
      throw new Error("media target must be an image or canvas");
    }, MAX_MEDIA_PIXELS);

    let bytes;
    if (media.kind === "pixels") {
      const match = /^data:([^;,]+);base64,(.*)$/.exec(media.data);
      if (!match) throw new Error("media did not produce base64 image data");
      bytes = Buffer.from(match[2], "base64");
    } else bytes = await locator.screenshot({ type: "png", timeout: DEFAULT_TIMEOUT });

    const sourceSha256 = createHash("sha256").update(bytes).digest("hex");
    if (typeof args.reject_source_sha256 === "string" && sourceSha256 === args.reject_source_sha256.toLowerCase()) {
      throw new Error("media source matches the rejected fingerprint");
    }
    const saved = await validateAndWrite({ args, destination, bytes, contentType: "image/png" });
    return text(`media saved to ${destination} (${media.width}x${media.height}, ${saved.bytes} bytes, sha256 ${saved.sha256}, source sha256 ${sourceSha256})`);
  },
  async browser_tab_new(args) {
    bindingRevision++;
    if (recoveryRequired) throw new Error("task session lost; request a fresh browser_navigate or close the task");
    if (MANAGED_ROUTING && typeof args.url === "string") await prepareManagedNavigation(args);
    await ensureContext();
    const page = await context.newPage();
    registerPage(page);
    activeIndex = pages.indexOf(page);
    if (MANAGED_ROUTING && typeof args.url === "string") return HANDLERS.browser_navigate(args);
    if (typeof args.url === "string") {
      const hydration = await maybeHydrate(args.url);
      const started = Date.now();
      const remaining = () => Math.max(1, DEFAULT_TIMEOUT - (Date.now() - started));
      let response;
      try {
        response = await runObservedNavigation(page, args.url, remaining, () => page.goto(args.url, { waitUntil: "load", timeout: remaining() }));
      } catch (error) {
        if (proxyRelay?.getLastFailure()) throw classifyProxyError(error);
        throw new Error(`tab ${activeIndex} created; navigation did not complete (outcome unknown): ${error.message}`);
      }
      const status = response?.status() ?? null;
      if (status === 407 || proxyRelay?.getLastFailure()) throw classifyProxyError(new Error("proxy failure"), status);
      const classification = await navigationClassification(page, status, remaining());
      if (classification) return text(`tab ${activeIndex} created; navigation to ${page.url()} (status ${status ?? "n/a"}${classification})`);
      await verifyHydratedAccount(page, hydration);
      return text(`opened tab ${activeIndex} (status ${status ?? "n/a"})`);
    }
    return text(`opened tab ${activeIndex}`);
  },
  async browser_tab_list() {
    const rows = await Promise.all(pages.map(async (p, i) => `${i}${i === activeIndex ? "*" : " "} ${p.url()} ${await p.title()}`));
    return text(rows.join("\n") || "(no tabs)");
  },
  async browser_tab_switch(args) {
    if (!pages[args.index]) throw new Error(`no tab at index ${args.index}`);
    bindingRevision++; activeIndex = args.index;
    return text(`active tab ${activeIndex}`);
  },
  async browser_tab_close(args) {
    bindingRevision++;
    const index = Number.isFinite(args.index) ? args.index : activeIndex;
    const page = pages[index];
    if (!page) throw new Error(`no tab at index ${index}`);
    await page.close();
    pages.splice(index, 1);
    if (activeIndex >= pages.length) activeIndex = Math.max(0, pages.length - 1);
    return text(`closed tab ${index}`);
  },
  async browser_configure(args) {
    if (args.humanize !== undefined) {
      if (typeof args.humanize !== "boolean") throw new Error("humanize must be boolean");
      SESSION_CONFIG.humanize = args.humanize;
    }
    return text({ configured: true, humanize: SESSION_CONFIG.humanize });
  },
  async browser_rotate_proxy(args = {}) {
    if (!TASK_CONFIG.proxy) throw new Error("proxy is not configured for this browser task");
    if (!CONFIG_DIR) throw new Error("PROMETHEUS_CONFIG_DIR is required for proxy sessions");
    if (Object.keys(args).some(k => k !== "retain_associations")) throw new Error("invalid browser_rotate_proxy arguments");
    if (args.retain_associations !== undefined && typeof args.retain_associations !== "boolean") {
      throw new Error("retain_associations must be boolean");
    }
    await assertCanRotateSession(CONFIG_DIR, TASK_CONFIG, { allowOwnerId: proxySession?.ownerId ?? null });
    await closeBrowser();
    const rotated = await rotateSession(CONFIG_DIR, TASK_CONFIG, { retainAssociations: Boolean(args.retain_associations) });
    return text({ rotated: true, contextClosed: true, ...rotated });
  },
  async browser_close() {
    await closeBrowser();
    if (MANAGED_ROUTING) {
      managedBinding = null;
      managedAuthentication = null;
      managedRestoration = null;
      managedPendingFallback = null;
    }
    return text("browser closed");
  },
};

const send = (message) => {
  const serialized = JSON.stringify(message, (_key, value) => {
    if (typeof value !== 'string') return value;
    for (const secret of privateOutputValues) {
      value = value.replaceAll(secret, '[REDACTED]');
      const escaped = JSON.stringify(secret).slice(1, -1);
      if (escaped !== secret) value = value.replaceAll(escaped, '[REDACTED]');
    }
    return value;
  });
  process.stdout.write(`${serialized}\n`);
};
const reply = (id, result) => { if (id !== undefined && id !== null) send({ jsonrpc: "2.0", id, result }); };
const replyError = (id, message) => {
  if (id !== undefined && id !== null) send({ jsonrpc: "2.0", id, result: { content: [{ type: "text", text: message }], isError: true } });
};

async function handle(message) {
  const { id, method, params } = message || {};
  if (method === "initialize") return reply(id, { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: SERVER_INFO });
  if (method === "notifications/initialized" || method === "notifications/cancelled") return;
  if (method === "tools/list") return reply(id, { tools: TOOLS });
  if (method === "ping") return reply(id, {});
  if (method === "prometheus/release") {
    if (!MANAGED_ROUTING || !NATIVE_CAPABILITY || params?.capability !== NATIVE_CAPABILITY) {
      return replyError(id, "native browser ownership unavailable");
    }
    await closeBrowser({ preserveDenial: true });
    managedBinding = null;
    managedPendingFallback = null;
    return reply(id, {});
  }
  if (method === "prometheus/fallback") {
    if (!MANAGED_ROUTING || !NATIVE_CAPABILITY || params?.capability !== NATIVE_CAPABILITY || !managedPendingFallback) {
      return replyError(id, "native fallback authority unavailable");
    }
    const pending = managedPendingFallback;
    const current = currentManagedScope(pending.scope);
    if (!fallbackScopeMatches(pending.scope, params.scope) || !fallbackScopeMatches(current, pending.scope) ||
        managedUnknownAction || lastDenial?.retryable === false) {
      return replyError(id, "fallback scope changed or transition blocked");
    }
    managedFallbacks.set(JSON.stringify(pending.scope), Object.freeze({ ...pending.scope }));
    // Only re-open the pending navigation. Never replay a click or submission.
    const controller = new AbortController();
    activeRequest = { id, controller, signal: controller.signal };
    try { return reply(id, await HANDLERS.browser_navigate(pending.args)); }
    catch (error) { return replyError(id, `fallback navigation failed: ${classifyProxyError(error).message}; inspect browser status before continuing`); }
    finally { if (activeRequest?.id === id) activeRequest = null; }
  }
  if (method === "tools/call") {
    const name = params?.name;
    const args = params?.arguments || {};
    if (!TOOL_NAMES.has(name)) return replyError(id, `unknown tool: ${name}`);
    if (MANAGED_ROUTING && managedAuthentication && ![
      "browser_status", "browser_close", "browser_navigate", "browser_tab_new",
    ].includes(name)) {
      const current = currentManagedScope(managedScope);
      // Standalone managed clients have no native identity and cannot fall back.
      // They still invalidate authentication and proxy generations correctly.
      const unchanged = current && current.record === managedScope.record && current.generation === managedScope.generation &&
        current.proxySession === managedScope.proxySession && current.proxyGeneration === managedScope.proxyGeneration;
      if (!unchanged) {
        const revoked = managedScope;
        await closeBrowser({ preserveDenial: true });
        managedBinding = null;
        managedFallbacks.delete(JSON.stringify(revoked));
        managedAuthentication = null;
        managedScope = null;
        managedRestoration = null;
        managedTransition = { reason: "authentication-generation-changed", nextAction: "navigate" };
        return reply(id, {
          ...text("authentication generation changed; request fresh navigation before further operations"),
          isError: true, _meta: { prometheusRevokedScope: revoked },
        });
      }
    }
    if (sessionLost) await closeBrowser({ preserveTakeoverLoss: true });
    if (takeoverLost && !["browser_status", "browser_close"].includes(name)) return replyError(id, "original human-control session lost; close the task before starting a new session");
    if (humanControl && !["browser_status", "browser_close", "browser_handback"].includes(name)) return replyError(id, "human control active; agent access is paused");
    if (inspectionRequired && !["browser_status", "browser_close", "browser_snapshot"].includes(name)) return replyError(id, "inspect the original page with browser_snapshot before further actions");
    if (inspectionRequired && name === "browser_snapshot" && (args.frame !== undefined || handbackPage?.isClosed() || pages[activeIndex] !== handbackPage)) return replyError(id, "original page inspection unavailable; close the task");
    const controller = new AbortController();
    activeRequest = { id, controller, signal: controller.signal };
    if (name !== "browser_status" && name !== "browser_close") proxyRelay?.clearLastFailure();
    try {
      const result = await HANDLERS[name](args);
      if (MANAGED_ROUTING && NATIVE_CAPABILITY && managedScope) {
        result._meta = { ...result._meta, prometheusScope: { ...managedScope } };
      }
      if (MANAGED_ROUTING && ["browser_click", "browser_fill_form", "browser_press_key", "browser_upload_image"].includes(name)) {
        try {
          const outcome = JSON.parse(result.content?.find(item => item.type === "text")?.text);
          if (outcome.dispatch === "unknown" || ["unknown", "unresolved"].includes(outcome.status)) managedUnknownAction = true;
        } catch { /* Legacy results have no structured outcome. */ }
      }
      if (name !== "browser_status" && name !== "browser_close" && proxyRelay?.getLastFailure()) {
        throw classifyProxyError(new Error("proxy failure"));
      }
      if (inspectionRequired && name === "browser_snapshot" && !result.isError) { inspectionRequired = false; handbackPage = null; }
      reply(id, result);
    } catch (err) {
      if (MANAGED_ROUTING && ["browser_click", "browser_fill_form", "browser_press_key", "browser_upload_image"].includes(name)) managedUnknownAction = true;
      replyError(id, `${name} failed: ${classifyProxyError(err).message}`);
    }
    finally { if (activeRequest?.id === id) activeRequest = null; }
    return;
  }
  if (id !== undefined && id !== null) send({ jsonrpc: "2.0", id, error: { code: -32601, message: `method not found: ${method}` } });
}

let queue = Promise.resolve();
const reader = createInterface({ input: process.stdin });
reader.on("line", (line) => {
  if (!line.trim()) return;
  let message;
  try { message = JSON.parse(line); } catch { return; }
  if (humanControl && message.method === "tools/call" && !["browser_status", "browser_close", "browser_handback"].includes(message.params?.name)) {
    replyError(message.id, "human control active; agent access is paused");
    return;
  }
  if (message.method === "notifications/cancelled") {
    if (activeRequest?.id === message.params?.requestId) activeRequest.controller.abort();
    return;
  }
  queue = queue.then(() => handle(message)).catch((err) => {
    const safe = sanitizePoolProxyError(err instanceof Error ? err.stack : String(err), TASK_CONFIG);
    process.stderr.write(`prometheus-browser: handler error: ${safe}\n`);
  });
});
reader.on("close", () => { activeRequest?.controller.abort(); queue = queue.then(() => closeBrowser()).finally(() => process.exit(0)); });
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.once(signal, () => { activeRequest?.controller.abort(); void queue.then(() => closeBrowser()).finally(() => process.exit(signal === "SIGINT" ? 130 : 143)); });
}
