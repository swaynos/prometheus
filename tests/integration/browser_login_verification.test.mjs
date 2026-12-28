import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chromium } from "playwright";
import { observeLoginAccount, classifyLoginError, loginFailure } from "../../scripts/opencode-browser-login-verification.mjs";
import { captureAuthenticationSnapshot, buildHealthContext } from "../../scripts/opencode-browser-health.mjs";

for (const origin of [`https://site-${randomUUID().slice(0, 8)}.example`, "https://chatgpt.com", "https://www.roblox.com"]) {
  test(`production identity observation has no privileged website API: ${origin}`, async t => {
    const browser = await chromium.launch({ channel: "chromium", headless: true });
    t.after(() => browser.close());
    const context = await browser.newContext();
    let requests = 0;
    await context.route("**/*", route => {
      requests++;
      assert.equal(route.request().url(), `${origin}/protected`);
      return route.fulfill({ contentType: "text/html",
        body: '<button aria-label="My profile">Private account label</button><h1>Private document</h1>' });
    });
    const page = await context.newPage();
    await page.goto(`${origin}/protected`);
    assert.deepEqual(await observeLoginAccount(page, { identityKey: "private-attempt-key" }),
      { state: "inconclusive", reason: "human-account-verification-required" });
    assert.equal(requests, 1, "no guessed or website-specific account endpoints");
    await page.setContent("<title>Just a moment...</title><div id=challenge-stage>Challenge</div>");
    assert.deepEqual(await observeLoginAccount(page), { state: "access-denied" });
    assert.equal(requests, 1);
  });
}

test("generic snapshot learns unfamiliar controls without saving account labels or page contents", async t => {
  const browser = await chromium.launch({ channel: "chromium", headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const origin = `https://site-${randomUUID().slice(0, 8)}.example`;
  await context.route("**/*", route => route.fulfill({ contentType: "text/html",
    body: '<header><button>Sign in</button></header>' }));
  const page = await context.newPage();
  await page.goto(`${origin}/claims?secret=private`);
  const before = await captureAuthenticationSnapshot(page, [origin]);
  await page.setContent('<header><button id="profile-private-person">Profile private-person@example.net</button><a href="/logout">Sign out</a></header><h1>Private medical contents</h1>');
  const after = await captureAuthenticationSnapshot(page, [origin]);
  const health = buildHealthContext({ before, after, origins: [origin] });
  assert.equal(health.checkUrl, `${origin}/claims`);
  assert.ok(health.signals.healthySelectors.length);
  assert.doesNotMatch(JSON.stringify(health), /private-person|Private medical|secret|private/);
});

test("failure diagnostics retain the actual phase and never echo raw exceptions", () => {
  for (const [error, phase, code] of [
    [new Error("private launch error"), "reference-launch", "launch_failed"],
    [Object.assign(new Error("private URL"), { name: "TimeoutError" }), "reference-navigation", "timeout"],
    [new Error("page.goto: net::ERR_CONNECTION_RESET private-token"), "verifying", "network_error"],
    [new Error("private disk contents"), "publication", "publication_failed"],
    [loginFailure("authentication_inconclusive", "capture-readiness"), "capturing", "authentication_inconclusive"],
  ]) {
    const result = classifyLoginError(error, phase);
    assert.equal(result.code, code);
    assert.doesNotMatch(JSON.stringify(result), /private/);
  }
  assert.deepEqual(classifyLoginError(new Error("private"), "verifying", true),
    { phase: "verification", code: "interrupted" });
});
