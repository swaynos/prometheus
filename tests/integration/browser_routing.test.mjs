import test from "node:test";
import assert from "node:assert/strict";
import {
  classifyRestoration,
  fallbackScopeMatches,
  routeBrowser,
  taskRoleConfig,
} from "../../scripts/opencode-browser-routing.mjs";

const scope = Object.freeze({
  sessionID: "session-a", record: "chat", generation: "generation-a",
  origin: "https://chat.example", proxySession: null, proxyGeneration: null,
});

test("canonical routes prefer saved authentication but honor explicit anonymous and login requests", () => {
  assert.equal(routeBrowser({}).role, "task");
  assert.equal(routeBrowser({ authentication: scope }).role, "authenticated-task");
  assert.equal(routeBrowser({ authentication: scope, anonymous: true }).role, "task");
  assert.equal(routeBrowser({ authentication: scope, loginRequested: true }).role, "login");
  assert.equal(routeBrowser({ authenticationRequired: true }).role, "login");
});

test("failed restoration offers fallback without a fresh-login requirement", () => {
  const route = routeBrowser({ authentication: scope, restoration: "unauthenticated" });
  assert.equal(route.role, "authenticated-task");
  assert.equal(route.nextAction, "request-fallback");
  assert.equal(route.reason, "authentication-restoration-failed");
  assert.equal(routeBrowser({ authentication: scope, restoration: "inconclusive" }).nextAction, "verify-authentication");
  assert.equal(routeBrowser({ authentication: scope, restoration: "authenticated" }).nextAction, "continue");
});

test("fallback requires a matching native authorization, not a model approval or auto flag", () => {
  for (const extra of [{ authorized: true }, { auto: true }, { sessionID: "session-a" }]) {
    assert.equal(routeBrowser({ authentication: scope, restoration: "unauthenticated", ...extra }).role, "authenticated-task");
  }
  const grant = { ...scope };
  assert.equal(routeBrowser({ authentication: scope, fallback: grant }).role, "authenticated-task-fallback");
  for (const key of Object.keys(scope)) {
    assert.equal(fallbackScopeMatches(scope, { ...grant, [key]: "other" }), false, key);
  }
  assert.equal(fallbackScopeMatches(scope, grant), true);
  assert.equal(fallbackScopeMatches({}, {}), false);
});

test("unrelated anonymous tasks never inherit a fallback", () => {
  assert.equal(routeBrowser({ fallback: scope }).role, "task");
  assert.equal(routeBrowser({ authentication: scope, fallback: scope, anonymous: true }).role, "task");
});

test("failed fallback requests login; failed fresh authentication cycle stops", () => {
  const switching = routeBrowser({
    authentication: scope, fallback: scope, restoration: "unauthenticated", restorationRole: "authenticated-task",
  });
  assert.equal(switching.role, "authenticated-task-fallback");
  assert.equal(switching.nextAction, "continue");
  assert.equal(routeBrowser({ authentication: scope, fallback: scope, restoration: "unauthenticated" }).role, "login");
  assert.equal(routeBrowser({
    authentication: scope, fallback: scope, restoration: "unauthenticated", renewed: true,
  }).nextAction, "stop");
});

test("denial, unknown actions and rejected permission prohibit automatic transitions", () => {
  for (const blocker of ["access-denied", "action-outcome-unknown", "proxy-failure", "fallback-denied"]) {
    const route = routeBrowser({ authentication: scope, fallback: scope, blocker });
    assert.equal(route.nextAction, "stop", blocker);
    assert.equal(route.reason, blocker);
  }
});

test("role configs force owned headless full browsers and reject incompatible presets", () => {
  const legacy = { channel: "chrome", executionMode: "external-cdp", cdpOptions: { endpoint: "http://127.0.0.1:9222" }, humanize: true };
  assert.deepEqual(taskRoleConfig(legacy, "task"), { channel: "chromium", humanize: true });
  assert.deepEqual(taskRoleConfig(legacy, "authenticated-task"), { channel: "chromium", humanize: true });
  assert.deepEqual(taskRoleConfig(legacy, "authenticated-task-fallback"), { channel: "chrome", humanize: true });
  assert.deepEqual(legacy.cdpOptions, { endpoint: "http://127.0.0.1:9222" });
  assert.throws(() => taskRoleConfig(legacy, "interactive"), /unsupported/);
  assert.throws(() => taskRoleConfig({ channel: "default", profile: "pw-desktop-firefox" }, "task"), /Chromium/);
});

const health = {
  checkUrl: "https://chat.example/",
  signals: { healthySelectors: ["#user-account"], unhealthySelectors: ["#login"], unhealthyUrlPaths: [], externalAuthOrigins: [] },
  after: { hasAuthForm: false },
};
const live = {
  url: "https://chat.example/", origin: "https://chat.example", pathname: "/",
  httpStatus: 200, matchedHealthySelectors: [], matchedUnhealthySelectors: [], hasAuthForm: false,
};

test("restoration has three states and needs positive logged-out evidence to fail", () => {
  assert.equal(classifyRestoration({ health, live }).state, "inconclusive");
  assert.equal(classifyRestoration({ health, live: { ...live, matchedHealthySelectors: ["#user-account"] } }).state, "authenticated");
  assert.equal(classifyRestoration({ health, live: { ...live, matchedUnhealthySelectors: ["#login"] } }).state, "unauthenticated");
  assert.equal(classifyRestoration({
    health, live: { ...live, matchedHealthySelectors: ["#user-account"], matchedUnhealthySelectors: ["#login"] },
  }).state, "inconclusive");
});

test("HTTP errors and off-origin observations cannot masquerade as failed restoration", () => {
  for (const httpStatus of [401, 403, 407, 429, 500, 503]) {
    assert.equal(classifyRestoration({
      health, live: { ...live, httpStatus, matchedUnhealthySelectors: ["#login"] },
    }).state, "inconclusive", String(httpStatus));
  }
  assert.equal(classifyRestoration({
    health, live: { ...live, origin: "https://unapproved.example", url: "https://unapproved.example/", matchedUnhealthySelectors: ["#login"] },
  }).state, "inconclusive");
});

test("only captured signals and an actually captured logged-out form count", () => {
  assert.equal(classifyRestoration({
    health, live: { ...live, matchedUnhealthySelectors: ["#unrelated"], matchedHealthySelectors: ["#fake-account"] },
  }).state, "inconclusive");
  assert.equal(classifyRestoration({ health, live: { ...live, hasAuthForm: true } }).state, "inconclusive");
  assert.equal(classifyRestoration({
    health: { ...health, before: { hasAuthForm: true } }, live: { ...live, hasAuthForm: true },
  }).state, "unauthenticated");
});
