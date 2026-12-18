import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { observeLoginAccount } from "../../scripts/opencode-browser-login-verification.mjs";

test("trusted ChatGPT account check returns only keyed identity proof and distinguishes denial", async t => {
  const browser = await chromium.launch({ channel: "chromium", headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext();
  let status = 200, id = "synthetic-account-A", requests = 0;
  await context.route("**/*", route => {
    const url = new URL(route.request().url());
    assert.equal(url.origin, "https://chatgpt.com");
    if (url.pathname === "/api/auth/session") {
      requests++;
      return route.fulfill({ status, contentType: "application/json",
        body: JSON.stringify({ user: { id, name: "private-name" }, accessToken: "private-access-token" }) });
    }
    return route.fulfill({ contentType: "text/html",
      body: '<button data-testid="accounts-profile-button">Private account label</button><h1>Private chat contents</h1><a href="/auth/login">Log in</a>' });
  });
  const page = await context.newPage();
  await page.goto("https://chatgpt.com/");
  const identityKey = "private-attempt-key";
  const source = await observeLoginAccount(page, { identityKey });
  assert.equal(source.state, "verified");
  assert.equal(source.accountDigest.length, 64);
  assert.doesNotMatch(JSON.stringify(source), /private-|synthetic-account-A|Private/);
  assert.deepEqual(await observeLoginAccount(page, { identityKey }), source);
  id = "synthetic-account-B";
  assert.notEqual((await observeLoginAccount(page, { identityKey })).accountDigest, source.accountDigest);
  status = 401;
  assert.deepEqual(await observeLoginAccount(page, { identityKey }), { state: "logged-out" });
  status = 403;
  assert.deepEqual(await observeLoginAccount(page, { identityKey }), { state: "access-denied" });
  await page.setContent("<title>Just a moment...</title><div id=challenge-stage>Challenge</div>");
  const before = requests;
  assert.deepEqual(await observeLoginAccount(page, { identityKey }), { state: "access-denied" });
  assert.equal(requests, before, "challenge must stop account requests");
});

test("trusted Roblox account check uses read-only endpoint and never returns account labels", async t => {
  const browser = await chromium.launch({ channel: "chromium", headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext();
  await context.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin === "https://users.roblox.com") {
      assert.equal(url.pathname, "/v1/users/authenticated");
      assert.equal(route.request().method(), "GET");
      return route.fulfill({ contentType: "application/json",
        headers: { "Access-Control-Allow-Origin": "https://www.roblox.com", "Access-Control-Allow-Credentials": "true" },
        body: JSON.stringify({ id: 123456, name: "private-name" }) });
    }
    assert.equal(url.origin, "https://www.roblox.com");
    return route.fulfill({ contentType: "text/html", body: '<button id="navbar-settings">Private label</button>' });
  });
  const page = await context.newPage();
  await page.goto("https://www.roblox.com/");
  const result = await observeLoginAccount(page, { identityKey: "private-key" });
  assert.equal(result.state, "verified");
  assert.doesNotMatch(JSON.stringify(result), /123456|private-name|Private label/);
});
