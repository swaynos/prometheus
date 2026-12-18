// Trusted, read-only account checks. Results contain only fixed classifications
// and an attempt-keyed account digest, never account labels or response bodies.
import { createHmac } from "node:crypto";
import { taskRoleConfig } from "./opencode-browser-routing.mjs";
import { browserLaunchOptions, browserContextOptions } from "./opencode-browser-runtime.mjs";
import { evaluatePageHealth } from "./opencode-browser-health.mjs";
import { classifyRestoration } from "./opencode-browser-routing.mjs";

export async function loginAccessDenied(page, httpStatus) {
  if (Number.isInteger(httpStatus) && httpStatus >= 400) return true;
  return page.evaluate(() => Boolean(
    document.querySelector("#challenge-running, #challenge-stage") ||
    /^\/cdn-cgi\/challenge-platform\//.test(location.pathname) ||
    /^(just a moment|attention required|access denied)[.!…\s]*$/i.test(document.title.trim())
  ));
}

export async function observeLoginAccount(page, { identityKey }) {
  const origin = new URL(page.url()).origin;
  let result;
  if (await loginAccessDenied(page)) return { state: "access-denied" };
  if (origin === "https://chatgpt.com") {
    await page.locator('[data-testid="accounts-profile-button"], [data-testid="profile-button"], [data-testid="user-menu-button"], [aria-label="Open profile menu"], [aria-label="Open user menu"], a[href="/auth/login"]').first()
      .waitFor({ state: "visible", timeout: 5000 }).catch(() => {});
    result = await page.evaluate(async () => {
      const response = await fetch("/api/auth/session", { credentials: "include", redirect: "error", signal: AbortSignal.timeout(5000) });
      if (response.status === 401) return { state: "logged-out" };
      if (!response.ok) return { state: "access-denied" };
      const body = await response.json();
      const id = body?.user?.id;
      const profile = document.querySelector('[data-testid="accounts-profile-button"], [data-testid="profile-button"], [data-testid="user-menu-button"], [aria-label="Open profile menu"], [aria-label="Open user menu"]');
      return typeof id === "string" && id.length > 0 && id.length <= 256 && profile?.getClientRects().length
        ? { state: "verified", id }
        : { state: "inconclusive" };
    });
  } else if (origin === "https://www.roblox.com") {
    await page.locator("#navbar-settings, #nav-settings, #nav-logout, #login-button, input[type=password]").first()
      .waitFor({ state: "visible", timeout: 5000 }).catch(() => {});
    result = await page.evaluate(async () => {
      const response = await fetch("https://users.roblox.com/v1/users/authenticated", { credentials: "include", redirect: "error", signal: AbortSignal.timeout(5000) });
      if (response.status === 401) return { state: "logged-out" };
      if (!response.ok) return { state: "access-denied" };
      const body = await response.json();
      const profile = document.querySelector("#navbar-settings, #nav-settings, #nav-logout, a[href*='/users/'][href*='/profile']");
      return Number.isSafeInteger(body?.id) && body.id > 0 && profile?.getClientRects().length
        ? { state: "verified", id: String(body.id) }
        : { state: "inconclusive" };
    });
  } else return { state: "inconclusive", reason: "trusted-account-check-unavailable" };
  if (result.state !== "verified") return { state: result.state };
  return { state: "verified", accountDigest: createHmac("sha256", identityKey).update(`${origin}\0${result.id}`).digest("hex") };
}

export async function verifyLoginCandidate({ candidate, browserConfig, chromium, proxyServer, signal,
  distribution = "chromium", observeAccount = observeLoginAccount }) {
  const config = taskRoleConfig(browserConfig,
    distribution === "chrome" ? "authenticated-task-fallback" : "authenticated-task");
  signal?.throwIfAborted();
  const browser = await chromium.launch({
    ...browserLaunchOptions(config, true), timeout: 30000,
    ...(proxyServer ? { proxy: { server: proxyServer } } : {}),
  });
  const abort = () => { void browser.close().catch(() => {}); };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    const context = await browser.newContext({ ...browserContextOptions(config), storageState: candidate.storageState });
    if (candidate.sessionStorage) {
      await context.addInitScript(sessions => {
        for (const [key, value] of Object.entries(sessions[location.origin] || {})) sessionStorage.setItem(key, value);
      }, candidate.sessionStorage);
    }
    // Do not send candidate credentials to off-scope top-level documents.
    await context.route("**/*", route => {
      const request = route.request();
      if (request.isNavigationRequest() && request.frame() === request.frame().page().mainFrame() &&
          !candidate.origins.includes(new URL(request.url()).origin)) return route.abort("blockedbyclient");
      return route.fallback();
    });
    const page = await context.newPage();
    const response = await page.goto(candidate.checkUrl, { waitUntil: "domcontentloaded", timeout: 30000 });
    if (!response || await loginAccessDenied(page, response.status())) return { state: "access-denied", distribution };
    await page.waitForLoadState("load", { timeout: 10000 }).catch(() => {});
    signal?.throwIfAborted();
    const account = await observeAccount(page, { identityKey: candidate.identityKey });
    if (account.state === "verified") {
      return { state: account.accountDigest === candidate.accountDigest ? "verified" : "account-mismatch",
        distribution, sameAccount: account.accountDigest === candidate.accountDigest };
    }
    if (account.state === "access-denied") return { state: "access-denied", distribution };
    // Only a positive logged-out reference authorizes fallback, even when the
    // account endpoint returns 401. Absence of identity is not a logout verdict.
    const assessment = await evaluatePageHealth(page, candidate.health, {
      httpStatus: response.status(), approvedOrigins: candidate.origins, timeoutMs: 5000,
    });
    const restoration = classifyRestoration({ health: candidate.health, live: assessment.live, approvedOrigins: candidate.origins });
    return { state: restoration.state === "unauthenticated" ? "logged-out" : "inconclusive", distribution };
  } finally {
    signal?.removeEventListener("abort", abort);
    await browser.close();
  }
}
