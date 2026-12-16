import test from "node:test";
import assert from "node:assert/strict";
import { BrowserWorker } from "../../scripts/opencode-browser-worker.mjs";
import { managedFixture, managedServer as server, textOf } from "./managed_fixture.mjs";
import { execFileSync } from "node:child_process";

function ownedMacBrowser(worker) {
  if (process.platform !== "darwin") return null;
  const rows = execFileSync("ps", ["-axo", "pid=,ppid=,comm="], { encoding: "utf8" }).split("\n")
    .map(line => line.match(/^\s*(\d+)\s+(\d+)\s+(.+)$/)).filter(Boolean)
    .map(match => ({ pid: Number(match[1]), parent: Number(match[2]), command: match[3] }));
  const owned = new Set([worker.pid]);
  let changed;
  do {
    changed = false;
    for (const row of rows) if (owned.has(row.parent) && !owned.has(row.pid)) { owned.add(row.pid); changed = true; }
  } while (changed);
  const browser = rows.find(row => owned.has(row.pid) && /\/Contents\/MacOS\/Google Chrome(?: for Testing)?$/.test(row.command));
  assert.ok(browser, "an actual owned macOS browser process exists");
  const args = execFileSync("ps", ["-p", String(browser.pid), "-o", "args="], { encoding: "utf8" });
  assert.match(args, /--headless(?:[=\s]|$)/, "owned task process is genuinely headless");
  return browser;
}

test("actual managed MCP uses owned full Chromium, prefers saved auth, honors anonymous and retires takeover", async t => {
  const f = await managedFixture(t);
  const catalog = await f.worker.request("tools/list", {});
  assert.equal(catalog.tools.some(tool => ["browser_takeover", "browser_handback"].includes(tool.name)), false);
  let status = JSON.parse(textOf(await f.worker.call("browser_status", {})));
  assert.equal(status.contextOpen, false);
  assert.equal(status.configuredDistribution, "chromium");
  assert.equal(status.launchOptions.channel, "chromium");
  assert.equal(status.launchOptions.headless, true);
  let nav = await f.worker.call("browser_navigate", { url: `${f.origin}/` });
  assert.equal(nav.isError, undefined, textOf(nav));
  status = JSON.parse(textOf(await f.worker.call("browser_status", {})));
  assert.equal(status.role, "task");
  assert.equal(status.authentication.loaded, false);
  assert.equal(status.ownership, "managed");
  assert.equal(status.mode, "headless");
  const ordinaryProcess = ownedMacBrowser(f.worker);
  if (ordinaryProcess) assert.match(ordinaryProcess.command, /Google Chrome for Testing$/);
  f.seed();
  nav = await f.worker.call("browser_navigate", { url: `${f.origin}/` });
  assert.equal(nav.isError, undefined, textOf(nav));
  status = JSON.parse(textOf(await f.worker.call("browser_status", {})));
  assert.equal(status.role, "authenticated-task");
  assert.equal(status.authentication.referenceMatch, "authenticated");
  assert.match(textOf(await f.worker.call("browser_snapshot", {})), /Private task evidence/);
  f.seed("replacement-generation");
  const stale = await f.worker.call("browser_snapshot", {});
  assert.equal(stale.isError, true);
  assert.match(textOf(stale), /generation changed/);
  const refreshed = await f.worker.call("browser_navigate", { url: `${f.origin}/` });
  assert.equal(refreshed.isError, undefined, textOf(refreshed));
  nav = await f.worker.call("browser_navigate", { url: `${f.origin}/`, authentication: "anonymous" });
  assert.equal(nav.isError, undefined, textOf(nav));
  status = JSON.parse(textOf(await f.worker.call("browser_status", {})));
  assert.equal(status.role, "task");
  assert.equal(status.authentication.loaded, false);
  assert.doesNotMatch(textOf(await f.worker.call("browser_snapshot", {})), /Private task evidence/);
  const unknown = await f.worker.call("browser_takeover", { user_requested: true });
  assert.equal(unknown.isError, true);
  t.diagnostic(`actual bundled full Chromium ${status.browserVersion}; legacy external endpoint was never used`);
  const lastProcess = ownedMacBrowser(f.worker);
  await f.worker.close();
  assert.throws(() => process.kill(f.worker.pid, 0), error => error.code === "ESRCH");
  if (lastProcess) assert.throws(() => process.kill(lastProcess.pid, 0), error => error.code === "ESRCH");
  t.diagnostic("Owned task process and worker exited; process inspection verified headless bundled Chrome for Testing.");
});

test("actual fallback switches only through private authority control and remains authentication/session scoped", {
  skip: process.env.PROMETHEUS_TEST_BROWSER_CHANNEL !== "chrome",
}, async t => {
  const f = await managedFixture(t, { requireChrome: true });
  f.seed();
  const nav = await f.worker.call("browser_navigate", { url: `${f.origin}/` });
  assert.equal(nav._meta?.prometheusRouting?.action, "request-fallback", textOf(nav));
  const scope = nav._meta.prometheusRouting.scope;
  let status = JSON.parse(textOf(await f.worker.call("browser_status", {})));
  assert.equal(status.role, "authenticated-task");
  assert.equal(status.authentication.referenceMatch, "unauthenticated");
  const forged = await f.worker.request("prometheus/fallback", { scope, capability: "model-approval-is-not-authority" });
  assert.equal(forged.isError, true);
  const fallback = await f.worker.fallback(scope);
  assert.equal(fallback.isError, undefined, textOf(fallback));
  status = JSON.parse(textOf(await f.worker.call("browser_status", {})));
  assert.equal(status.role, "authenticated-task-fallback");
  assert.equal(status.configuredDistribution, "installed-chrome");
  assert.equal(status.launchOptions.headless, true);
  assert.equal(status.authentication.referenceMatch, "authenticated");
  const fallbackProcess = ownedMacBrowser(f.worker);
  if (fallbackProcess) assert.equal(fallbackProcess.command, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome");
  assert.match(textOf(await f.worker.call("browser_snapshot", {})), /Private task evidence/);
  const again = await f.worker.call("browser_navigate", { url: `${f.origin}/` });
  assert.equal(again._meta?.prometheusRouting?.action, undefined);
  await f.worker.release();
  assert.equal(JSON.parse(textOf(await f.worker.call("browser_status", {}))).contextOpen, false);
  const afterRelease = await f.worker.call("browser_navigate", { url: `${f.origin}/` });
  assert.equal(afterRelease._meta?.prometheusRouting?.action, undefined);
  assert.equal(JSON.parse(textOf(await f.worker.call("browser_status", {}))).role, "authenticated-task-fallback");
  const unrelated = await managedFixture(t);
  await f.worker.call("browser_navigate", { url: `${unrelated.origin}/` });
  const unrelatedStatus = JSON.parse(textOf(await f.worker.call("browser_status", {})));
  assert.equal(unrelatedStatus.role, "task");
  assert.equal(unrelatedStatus.configuredDistribution, "chromium");
  const second = new BrowserWorker({ server, configDir: f.root, sessionID: "native-conversation-b", environment: f.environment });
  t.after(() => second.close());
  const newConversation = await second.call("browser_navigate", { url: `${f.origin}/` });
  assert.equal(newConversation._meta?.prometheusRouting?.action, "request-fallback");
  f.seed("generation-b");
  const renewed = await f.worker.call("browser_navigate", { url: `${f.origin}/` });
  assert.equal(renewed._meta?.prometheusRouting?.action, "request-fallback");
  const renewedStatus = JSON.parse(textOf(await f.worker.call("browser_status", {})));
  assert.equal(renewedStatus.role, "authenticated-task");
  assert.equal(renewedStatus.authentication.generation, "generation-b");
  t.diagnostic(`actual installed Chrome ${status.browserVersion} ran headlessly; native consent is qualified separately`);
});

test("failed fresh authentication stops rather than requesting another renewal", {
  skip: process.env.PROMETHEUS_TEST_BROWSER_CHANNEL !== "chrome",
}, async t => {
  const f = await managedFixture(t, { requireChrome: true });
  f.seed();
  f.expire();
  const first = await f.worker.call("browser_navigate", { url: `${f.origin}/` });
  await f.worker.fallback(first._meta.prometheusRouting.scope);
  let status = JSON.parse(textOf(await f.worker.call("browser_status", {})));
  assert.equal(status.routing.nextAction, "login");
  f.seed("fresh-generation");
  const fresh = await f.worker.call("browser_navigate", { url: `${f.origin}/` });
  await f.worker.fallback(fresh._meta.prometheusRouting.scope);
  status = JSON.parse(textOf(await f.worker.call("browser_status", {})));
  assert.equal(status.routing.nextAction, "stop");
  assert.equal(status.routing.reason, "fresh-authentication-restoration-failed");
});

test("an unknown consequential action prevents browser scope changes and cannot be cleared by closing", async t => {
  const f = await managedFixture(t);
  f.seed();
  await f.worker.call("browser_navigate", { url: `${f.origin}/` });
  const click = await f.worker.call("browser_click", {
    selector: "#account-menu", expect: { kind: "visible", selector: "#never-created" }, timeout: 0.1,
  });
  assert.equal(JSON.parse(textOf(click)).status, "unknown");
  const anonymous = await f.worker.call("browser_navigate", { url: `${f.origin}/`, authentication: "anonymous" });
  assert.equal(anonymous.isError, true);
  assert.match(textOf(anonymous), /action outcome unknown/);
  await f.worker.call("browser_close", {});
  const afterClose = await f.worker.call("browser_navigate", { url: `${f.origin}/`, authentication: "anonymous" });
  assert.equal(afterClose.isError, true);
  assert.match(textOf(afterClose), /action outcome unknown/);
});

test("closing an owned worker during a stalled navigation terminates its actual browser", {
  skip: process.platform !== "darwin", timeout: 20000,
}, async t => {
  const f = await managedFixture(t);
  await f.worker.call("browser_navigate", { url: `${f.origin}/` });
  const browser = ownedMacBrowser(f.worker);
  // Cleanup only this test's positively identified browser if the regression
  // reproduces. Never enumerate or terminate unrelated Chrome processes.
  t.after(() => { try { process.kill(browser.pid, "SIGTERM"); } catch (error) { if (error.code !== "ESRCH") throw error; } });
  const requested = f.waitForRequest("/stall");
  const navigation = f.worker.call("browser_navigate", { url: `${f.origin}/stall` }).catch(() => null);
  await requested;
  await f.worker.close();
  await navigation;
  assert.throws(() => process.kill(browser.pid, 0), error => error.code === "ESRCH");
  t.diagnostic("Stalled navigation did not keep an orphaned owned Chrome for Testing process alive.");
});
