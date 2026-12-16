import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chromium } from "playwright";
import { isolated, tool, until } from "../../packages/prometheus/test/native/helpers.mjs";
import { promptText } from "../../packages/prometheus/test/native/helpers.mjs";
import { managedFixture, managedServer } from "../integration/managed_fixture.mjs";
import { FALLBACK_PERMISSION } from "../../scripts/opencode-browser-authority.mjs";
import { profile } from "../../scripts/browser-profile.mjs";

const exec = promisify(execFile);
const callName = suffix => `prometheus-browser_browser_${suffix}`;
function browsersRoot() {
  let current = chromium.executablePath();
  while (current !== path.dirname(current)) {
    if (/^chromium-\d+$/.test(path.basename(current))) return path.dirname(current);
    current = path.dirname(current);
  }
  throw new Error("fixture bundled browser root not found");
}

async function setup(t, fixture, { installed = false } = {}) {
  const steps = new Map();
  const h = await isolated(t, { handler: input => {
    const conversation = ["Fallback route A again", "Fallback route B", "Authenticated route B", "Denied fallback route B"]
      .find(marker => promptText(input).includes(marker)) || "route-a";
    const step = steps.get(conversation) || 0;
    steps.set(conversation, step + 1);
    if (step === 0) return tool(input, callName("navigate"), { url: `${fixture.origin}/` });
    if (step === 1) return tool(input, callName("status"), {});
    if (step === 2) return tool(input, callName("snapshot"), {});
    return { text: "Browser route qualification complete." };
  } });
  const plugin = installed ? path.join(h.config, "prometheus-browser") : path.join(h.base, "browser-native-adapter");
  if (installed) {
    fs.copyFileSync(path.join(fixture.root, "prometheus-browser.json"), path.join(h.config, "prometheus-browser.json"));
    if (fs.existsSync(path.join(fixture.root, "prometheus-sessions"))) {
      fs.cpSync(path.join(fixture.root, "prometheus-sessions"), path.join(h.config, "prometheus-sessions"), { recursive: true });
      fs.chmodSync(path.join(h.config, "prometheus-sessions"), 0o700);
    }
    const configFile = path.join(h.config, "opencode.json");
    const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
    config.mcp = { servers: { "cuddly-winner-browser": {
      type: "local", command: [process.execPath, path.join(h.config, "opencode-playwright-mcp.mjs")], codemode: false,
      environment: {
        ...fixture.environment, PLAYWRIGHT_BROWSERS_PATH: browsersRoot(), CUDDLY_WINNER_CONFIG_DIR: h.config,
        PROMETHEUS_TEST_BROWSER_SERVER: path.join(plugin, "opencode-playwright-mcp.mjs"),
      },
    } } };
    fs.writeFileSync(configFile, JSON.stringify(config));
    // Real preparation, packaged exports, isolated dependencies and readiness.
    profile("install", { root: h.config, quiescent: true, migrate: true });
    await h.request("/api/location/reload", {});
    await until(async () => {
      const native = (await h.request("/api/plugin")).data.find(item => item.id === "prometheus-browser-native" || item.source?.path === plugin);
      if (native?.state.status === "failed") assert.fail(JSON.stringify(native));
      return native?.state.status === "active";
    }, 20000);
    return { ...h, installedRuntime: plugin };
  }
  fs.mkdirSync(plugin);
  fs.writeFileSync(path.join(plugin, "package.json"), JSON.stringify({ name: "browser-native-adapter", type: "module", exports: "./index.mjs" }));
  const environment = { ...fixture.environment, PLAYWRIGHT_BROWSERS_PATH: browsersRoot() };
  fs.writeFileSync(path.join(plugin, "index.mjs"), `
import {setupBrowserNative} from ${JSON.stringify(new URL("../../scripts/opencode-browser-native.mjs", import.meta.url).href)};
export default {id:'prometheus-browser-native',setup:ctx=>setupBrowserNative(ctx,{
  configDir:${JSON.stringify(fixture.root)},server:${JSON.stringify(managedServer)},environment:${JSON.stringify(environment)},nodeExecutable:${JSON.stringify(process.execPath)}
})};`);
  const configFile = path.join(h.config, "opencode.json");
  const config = JSON.parse(fs.readFileSync(configFile, "utf8"));
  config.plugins.push(plugin);
  config.permissions = [{ action: FALLBACK_PERMISSION, resource: "*", effect: "ask" }];
  config.mcp = { servers: { "prometheus-browser": {
    type: "local", command: [process.execPath, managedServer], codemode: false,
    environment: { ...environment, PROMETHEUS_CONFIG_DIR: fixture.root, PROMETHEUS_BROWSER_MANAGED: "1" },
  } } };
  fs.writeFileSync(configFile, JSON.stringify(config));
  await h.request("/api/location/reload", {});
  await until(async () => {
    const plugins = (await h.request("/api/plugin")).data;
    const native = plugins.find(item => item.id === "prometheus-browser-native" || item.source?.path === plugin);
    if (native?.state.status === "failed") assert.fail(JSON.stringify(native));
    return native?.state.status === "active";
  });
  return h;
}

async function toolParts(h, session) {
  const context = (await h.request(`/api/session/${session.id}/context`)).data;
  return context.filter(message => message.type === "assistant").flatMap(message => message.content).filter(part => part.type === "tool");
}

test("real native adapter drives anonymous and authenticated MCP routes in separate conversations", { timeout: 90000 }, async t => {
  const fixture = await managedFixture(t);
  const h = await setup(t, fixture);
  const a = await h.create();
  await h.request(`/api/session/${a.id}/prompt`, { text: "Anonymous route A" });
  await h.wait(a.id);
  const anonymous = await toolParts(h, a);
  assert.equal(anonymous.length, 3);
  assert.ok(anonymous.every(part => part.state.status === "completed"), JSON.stringify(anonymous));
  assert.match(JSON.stringify(anonymous), /chromium/);
  assert.doesNotMatch(JSON.stringify(anonymous), /Private task evidence/);
  fixture.seed();
  const b = await h.create();
  await h.request(`/api/session/${b.id}/prompt`, { text: "Authenticated route B" });
  await h.wait(b.id);
  const authenticated = await toolParts(h, b);
  assert.ok(authenticated.every(part => part.state.status === "completed"), JSON.stringify(authenticated));
  assert.match(JSON.stringify(authenticated), /authenticated-task/);
  assert.match(JSON.stringify(authenticated), /Private task evidence/);
  t.diagnostic("Real OpenCode native tools used separate private MCP workers; full Chromium completed anonymous and private reads.");
});

test("real native adapter gates installed headless Chrome fallback with consent", {
  timeout: 90000, skip: process.env.PROMETHEUS_TEST_BROWSER_CHANNEL !== "chrome",
}, async t => {
  const fixture = await managedFixture(t, { requireChrome: true });
  fixture.seed();
  const h = await setup(t, fixture);
  const a = await h.create();
  await h.request(`/api/session/${a.id}/prompt`, { text: "Fallback route A" });
  const pending = await until(async () => {
    const entries = (await h.request(`/api/session/${a.id}/permission`)).data;
    return entries.find(entry => entry.action === FALLBACK_PERMISSION);
  }, 20000);
  assert.equal(fixture.requests.some(request => request.distribution === "chrome"), false);
  await h.request(`/api/session/${a.id}/permission/${pending.id}/reply`, { decision: "once" });
  await h.wait(a.id);
  const parts = await toolParts(h, a);
  assert.ok(parts.every(part => part.state.status === "completed"), JSON.stringify(parts));
  assert.match(JSON.stringify(parts), /installed-chrome/);
  assert.match(JSON.stringify(parts), /authenticated-task-fallback/);
  assert.match(JSON.stringify(parts), /Private task evidence/);
  assert.ok(fixture.requests.some(request => request.distribution === "chrome"));
  const afterApproval = fixture.requests.length;
  await h.request(`/api/session/${a.id}/prompt`, { text: "Fallback route A again" });
  await h.wait(a.id);
  assert.deepEqual((await h.request(`/api/session/${a.id}/permission`)).data, []);
  assert.ok(fixture.requests.slice(afterApproval).length > 0);
  assert.ok(fixture.requests.slice(afterApproval).every(request => request.distribution === "chrome"));
  const b = await h.create();
  const beforeNewSession = fixture.requests.filter(request => request.distribution === "chrome").length;
  await h.request(`/api/session/${b.id}/prompt`, { text: "Fallback route B" });
  const secondPrompt = await until(async () => {
    const entries = (await h.request(`/api/session/${b.id}/permission`)).data;
    return entries.find(entry => entry.action === FALLBACK_PERMISSION);
  }, 20000);
  assert.equal(fixture.requests.filter(request => request.distribution === "chrome").length, beforeNewSession);
  await h.request(`/api/session/${b.id}/permission/${secondPrompt.id}/reply`, { decision: "reject" });
  await h.wait(b.id);
  t.diagnostic("No installed Chrome fixture request before consent. After native approval, actual headless Chrome restored private task access.");
  t.diagnostic("Same conversation reused Chrome without another prompt across turns; new conversation started in Chromium and prompted independently.");
});

test("real native adapter honors --auto and explicit fallback denial", {
  timeout: 90000, skip: process.env.PROMETHEUS_TEST_BROWSER_CHANNEL !== "chrome",
}, async t => {
  const fixture = await managedFixture(t, { requireChrome: true });
  fixture.seed();
  const h = await setup(t, fixture);
  const a = await h.create();
  await exec("opencode", ["--server", h.url, "run", "--auto", "--session", a.id, "Automatic fallback route A"],
    { cwd: h.root, env: h.env, timeout: 30000, maxBuffer: 1024 * 1024 });
  assert.match(JSON.stringify(await toolParts(h, a)), /Private task evidence/);
  const before = fixture.requests.filter(request => request.distribution === "chrome").length;
  const b = await h.create("build", [{ action: FALLBACK_PERMISSION, resource: "*", effect: "deny" }]);
  await exec("opencode", ["--server", h.url, "run", "--auto", "--session", b.id, "Denied fallback route B"],
    { cwd: h.root, env: h.env, timeout: 30000, maxBuffer: 1024 * 1024 });
  const denied = await toolParts(h, b);
  assert.ok(denied.some(part => part.state.status === "error"), JSON.stringify(denied));
  assert.equal(fixture.requests.filter(request => request.distribution === "chrome").length, before);
  t.diagnostic("Actual --auto completed installed Chrome private read; explicit denial produced no additional installed Chrome request.");
});

test("installed runtime and native adapter restore private access and consent-gated Chrome on macOS", {
  timeout: 120000, skip: process.platform !== "darwin" || process.env.PROMETHEUS_TEST_BROWSER_CHANNEL !== "chrome",
}, async t => {
  const fixture = await managedFixture(t, { requireChrome: true });
  fixture.seed();
  const h = await setup(t, fixture, { installed: true });
  const status = profile("status", { root: h.config });
  assert.deepEqual(status.drift, []);
  assert.equal(status.updateAvailable, false);
  assert.ok(fs.existsSync(path.join(h.installedRuntime, "node_modules/playwright/package.json")));
  const session = await h.create();
  await h.request(`/api/session/${session.id}/prompt`, { text: "Installed fallback route A" });
  const pending = await until(async () => (await h.request(`/api/session/${session.id}/permission`)).data
    .find(entry => entry.action === FALLBACK_PERMISSION), 20000);
  assert.equal(fixture.requests.some(request => request.distribution === "chrome"), false);
  await h.request(`/api/session/${session.id}/permission/${pending.id}/reply`, { decision: "once" });
  await h.wait(session.id);
  const parts = await toolParts(h, session);
  assert.ok(parts.length === 3 && parts.every(part => part.state.status === "completed"), JSON.stringify(parts));
  assert.match(JSON.stringify(parts), /installed-chrome/);
  assert.match(JSON.stringify(parts), /Private task evidence/);
  t.diagnostic("Real installed package, npm-prepared dependencies and native plugin exports passed on macOS; actual Chrome restored private fixture access after consent.");
});
