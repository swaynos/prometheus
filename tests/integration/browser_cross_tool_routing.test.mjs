import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { managedFixture, textOf } from "./managed_fixture.mjs";

async function fixture(t) {
  const f = await managedFixture(t);
  let expired = false;
  const requests = [];
  const site = http.createServer((request, response) => {
    requests.push(request.url);
    response.setHeader("content-type", "text/html");
    if (request.url === "/document") {
      response.end("<!doctype html><title>Document</title><p>Original document preserved</p>");
      return;
    }
    const signedIn = !expired || request.headers["x-prometheus-fixture-distribution"] === "chrome";
    response.end(`<!doctype html><title>Cross-tool fixture</title>
      <button id="account-menu" ${signedIn ? "" : "hidden"}>Account</button>
      <span id="login-control" ${signedIn ? "hidden" : ""}>Log in</span>`);
  });
  await new Promise(resolve => site.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${site.address().port}`;
  t.after(async () => { site.closeAllConnections(); await new Promise(resolve => site.close(resolve)); });
  f.seed();
  const recordFile = path.join(f.root, "prometheus-sessions", "fixture.json");
  const record = JSON.parse(fs.readFileSync(recordFile, "utf8"));
  record.origins = [origin];
  record.storageState.origins[0].origin = origin;
  record.health.checkUrl = `${origin}/`;
  record.health.before.url = `${origin}/`;
  record.health.after.url = `${origin}/`;
  fs.writeFileSync(recordFile, JSON.stringify(record));
  return { ...f, origin, requests, expire: () => { expired = true; } };
}

test("inconclusive task pages get one bounded reference check without replacing the active page", async t => {
  const f = await fixture(t);
  const navigation = await f.worker.call("browser_navigate", { url: `${f.origin}/document` });
  assert.equal(navigation.isError, undefined, textOf(navigation));
  const status = JSON.parse(textOf(await f.worker.call("browser_status", {})));
  assert.equal(status.authentication.referenceMatch, "authenticated");
  assert.equal(status.url, `${f.origin}/document`);
  assert.equal(f.requests.filter(url => url === "/").length, 1);
  assert.match(textOf(await f.worker.call("browser_snapshot", {})), /Original document preserved/);
  assert.equal(textOf(await f.worker.call("browser_tab_list", {})).split("\n").length, 1);
});

for (const method of ["browser_reload", "browser_session_health", "browser_tab_new"]) test(`${method} uses the same restoration routing as navigation`, async t => {
  const f = await fixture(t);
  await f.worker.call("browser_navigate", { url: `${f.origin}/` });
  f.expire();
  const result = await f.worker.call(method, method === "browser_session_health" ? { navigate_to_check_url: true }
    : method === "browser_tab_new" ? { url: `${f.origin}/` } : {});
  assert.equal(result.isError, undefined, textOf(result));
  assert.equal(result._meta?.prometheusRouting?.action, "request-fallback");
  const status = JSON.parse(textOf(await f.worker.call("browser_status", {})));
  assert.equal(status.authentication.referenceMatch, "unauthenticated");
  assert.equal(status.role, "authenticated-task");
});
