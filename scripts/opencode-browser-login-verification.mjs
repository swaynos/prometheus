// Site-independent restoration. DOM structure is authentication evidence, never
// account identity proof. Uncertain identity requires a separate local human check.
import { taskRoleConfig } from "./opencode-browser-routing.mjs";
import { browserLaunchOptions, browserContextOptions } from "./opencode-browser-runtime.mjs";
import { evaluatePageHealth } from "./opencode-browser-health.mjs";
import { classifyRestoration } from "./opencode-browser-routing.mjs";
import { reviewLoginIdentity } from "./opencode-browser-login-identity.mjs";

export function loginFailure(code, phase) {
  return Object.assign(new Error("login verification did not complete"), { loginCode: code, loginPhase: phase });
}

export function classifyLoginError(error, phase, aborted = false) {
  const normalizedPhase = phase === "verifying" ? "verification"
    : phase === "candidate-saved" || phase === "awaiting-fallback-approval" ? "verification"
    : ["opening-debug-settings", "awaiting-debug-enable", "awaiting-debug-approval", "capturing"].includes(phase) ? "attachment"
    : phase === "handoff-confirmed" ? "attachment"
    : phase === "releasing" ? "cleanup" : phase;
  return { phase: error?.loginPhase || normalizedPhase,
    code: aborted ? "interrupted" : error?.loginCode ||
      (error?.name === "TimeoutError" || error?.code === "ETIMEDOUT" ? "timeout"
        : phase === "publication" ? "publication_failed"
        : ["reference-launch", "human-launch", "capture-launch"].includes(phase) ? "launch_failed"
        : /net::ERR_|ECONNREFUSED|ENOTFOUND|ECONNRESET/.test(error?.message || "") ? "network_error"
        : "operation_failed") };
}

export async function loginAccessDenied(page, httpStatus) {
  if (Number.isInteger(httpStatus) && httpStatus >= 400) return true;
  return page.evaluate(() => Boolean(
    document.querySelector("#challenge-running, #challenge-stage") ||
    /^\/cdn-cgi\/challenge-platform\//.test(location.pathname) ||
    /^(just a moment|attention required|access denied)[.!…\s]*$/i.test(document.title.trim())
  ));
}

export async function observeLoginAccount(page) {
  if (await loginAccessDenied(page)) return { state: "access-denied" };
  return { state: "inconclusive", reason: "human-account-verification-required" };
}

export async function verifyLoginCandidate({ candidate, browserConfig, chromium, proxyServer, signal,
  distribution = "chromium", observeAccount = observeLoginAccount,
  identityDirectory, reviewIdentity = reviewLoginIdentity }) {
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
    const context = await browser.newContext({ ...browserContextOptions(config), storageState: candidate.storageState,
      serviceWorkers: "block" });
    if (candidate.sessionStorage) {
      await context.addInitScript(sessions => {
        for (const [key, value] of Object.entries(sessions[location.origin] || {})) sessionStorage.setItem(key, value);
      }, candidate.sessionStorage);
    }
    const page = await context.newPage();
    // Playwright routes alone do not intercept every redirect hop. A dedicated
    // Chromium interception session guards each main-document request before
    // network dispatch, including redirects. No source browser is attached here.
    const guard = await context.newCDPSession(page);
    const { frameTree } = await guard.send("Page.getFrameTree");
    let scopeViolation = false;
    guard.on("Fetch.requestPaused", event => {
      void (async () => {
        const allowed = event.frameId !== frameTree.frame.id ||
          candidate.origins.includes(new URL(event.request.url).origin);
        if (!allowed) scopeViolation = true;
        await guard.send(allowed ? "Fetch.continueRequest" : "Fetch.failRequest",
          allowed ? { requestId: event.requestId } : { requestId: event.requestId, errorReason: "BlockedByClient" });
      })().catch(() => { void page.close().catch(() => {}); });
    });
    await guard.send("Fetch.enable", { patterns: [{ urlPattern: "*", resourceType: "Document", requestStage: "Request" }] });
    // Block new top-level popup documents as well; verification owns one page.
    await context.route("**/*", route => {
      const request = route.request();
      if (request.isNavigationRequest() && request.frame() === request.frame().page().mainFrame() &&
          (request.frame().page() !== page || !candidate.origins.includes(new URL(request.url()).origin))) return route.abort("blockedbyclient");
      return route.fallback();
    });
    let response;
    try { response = await page.goto(candidate.checkUrl, { waitUntil: "domcontentloaded", timeout: 30000 }); }
    catch (error) {
      if (scopeViolation) return { state: "access-denied", reason: "off-approved-origin", distribution };
      throw error;
    }
    if (!response || await loginAccessDenied(page, response.status())) return { state: "access-denied", distribution };
    await page.waitForLoadState("load", { timeout: 10000 }).catch(() => {});
    signal?.throwIfAborted();
    if (scopeViolation) return { state: "access-denied", reason: "off-approved-origin", distribution };
    const account = await observeAccount(page, { identityKey: candidate.identityKey });
    if (account.state === "verified" && candidate.accountDigest && account.accountDigest) {
      return { state: account.accountDigest === candidate.accountDigest ? "verified" : "account-mismatch",
        distribution, sameAccount: account.accountDigest === candidate.accountDigest };
    }
    if (account.state === "access-denied") return { state: "access-denied", distribution };
    // Only a positive logged-out reference authorizes fallback. Absence of
    // identity is never a logout verdict.
    let restoration, lastLive;
    const deadline = Date.now() + 5000;
    do {
      signal?.throwIfAborted();
      const assessment = await evaluatePageHealth(page, candidate.health, {
        httpStatus: response.status(), approvedOrigins: candidate.origins, timeoutMs: 1000,
      });
      lastLive = assessment.live;
      restoration = classifyRestoration({ health: candidate.health, live: assessment.live, approvedOrigins: candidate.origins });
      // A SPA can initially render its logged-out shell. Do not authorize
      // fallback from that transient state while initialization is still bounded.
      if (restoration.state === "authenticated" || Date.now() >= deadline) break;
      await page.waitForTimeout(100);
    } while (true);
    if (restoration.state === "unauthenticated") return { state: "logged-out", distribution };
    // Unknown UI vocabulary is not another website eligibility gate. A trusted
    // human may resolve absent structural evidence by checking BOTH protected
    // access and identity. Never offer that override for conflicting evidence,
    // a visible auth form, a positive logged-out reference, or access denial.
    const reviewable = restoration.state === "authenticated" ||
      restoration.reason === "no-distinguishing-reference-matched";
    if (!reviewable || lastLive?.hasAuthForm || !candidate.sourceImage || !identityDirectory) {
      return { state: "inconclusive", distribution, reason: "authentication-or-identity-evidence-unavailable" };
    }
    if (await loginAccessDenied(page)) return { state: "access-denied", distribution };
    const restoredImage = await page.screenshot({ type: "png", timeout: 5000 });
    let review;
    try {
      review = await reviewIdentity({ sourceImage: Buffer.from(candidate.sourceImage, "base64"),
        restoredImage, directory: identityDirectory, signal });
    } catch {
      signal?.throwIfAborted();
      throw loginFailure("account_verification_inconclusive", "verification");
    }
    signal?.throwIfAborted();
    if (scopeViolation) return { state: "access-denied", reason: "off-approved-origin", distribution };
    return { state: review.state, distribution, sameAccount: review.state === "verified",
      method: "local-human-account-comparison" };
  } finally {
    signal?.removeEventListener("abort", abort);
    await browser.close();
  }
}
