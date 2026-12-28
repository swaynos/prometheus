// A real fork/IPC worker. Only browser operations are substituted; run the
// actual worker entry point, including its public error boundary.
import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright";
import { main, serveProtectedLogin, writeProtectedResult } from "../../scripts/opencode-browser-login.mjs";

await main(["worker"], { serveLogin: async (opts, dependencies) => {
  const fault = opts.name;
  if (fault === "exit") process.exit(1);
  if (fault === "malformed") {
    process.send({ error: "secret-marker", diagnostic: { attempt: opts.startupAttempt, status: "capture-failed",
      failure: { phase: "reference-navigation", operation: "page_goto", code: "timeout",
        reason: "secret-marker", elapsedMs: 1, timeoutMs: 100 } } });
    return;
  }
  if (fault === "stale") {
    writeProtectedResult(opts.configDir, fault, { status: "capture-failed", attempt: crypto.randomUUID(),
      failure: { phase: "reference-navigation", code: "network_error", operation: "page_goto",
        reason: "dns_failed", elapsedMs: 1, timeoutMs: 123 } });
    process.exit(1);
  }
  if (fault === "stall") return new Promise(() => {});
  if (fault === "expired") opts.prepareUntil = Date.now() - 1;
  if (fault === "deadline") opts.prepareUntil = Date.now() + 500;
  const mark = name => fs.appendFileSync(path.join(opts.configDir, "events"), `${name}\n`);
  const fail = message => { throw new Error(`${message} https://fixture.invalid/private?token=secret-marker`); };
  const page = {
    url: () => opts.url,
    async goto() {
      mark("goto");
      if (fault === "interrupt" || fault === "deadline") {
        if (fault === "interrupt") process.stdout.write("navigating");
        return new Promise(() => {});
      }
      if (["reset", "cleanup", "lost"].includes(fault)) fail("page.goto: net::ERR_CONNECTION_RESET");
      if (fault === "dns") fail("page.goto: net::ERR_NAME_NOT_RESOLVED");
      if (fault === "refused") throw Object.assign(new Error("secret-marker"), { code: "ECONNREFUSED" });
      if (fault === "certificate") fail("page.goto: net::ERR_CERT_AUTHORITY_INVALID");
      if (fault === "timeout") throw Object.assign(new Error("secret-marker"), { name: "TimeoutError" });
      if (fault === "cancel") throw new DOMException("secret-marker", "AbortError");
      if (fault === "closed") fail("Target page, context or browser has been closed");
      if (fault === "unknown") fail("unexpected secret-marker");
      return { status: () => fault === "denied" ? 403 : 200 };
    },
    async evaluate() {
      mark("inspect");
      if (fault === "inspect") fail("Execution context was destroyed, most likely because of a navigation");
      if (fault === "snapshot" && this.inspected) fail("secret-marker");
      if (fault === "success" && this.inspected) return { url: opts.url };
      this.inspected = true;
      return fault === "challenge";
    },
  };
  if (["proxy", "relay"].includes(fault)) opts.browser.proxy = { session: "fixture", strategy: "round-robin" };
  return serveProtectedLogin(opts, {
    ...dependencies,
    joinLoginHelper: async () => ({ generation: 1, release: () => mark("release") }),
    createLocalProxyRelay: async () => ({ getLastFailure: () => false, close: () => {
      mark("relay");
      if (fault === "relay") fail("secret-marker");
    } }),
    verifySessionGeneration: () => { if (page.navigated) fail("secret-marker"); page.navigated = true; },
    chromium: {
      executablePath: () => chromium.executablePath(),
      launch: async () => ({
        newContext: async () => ({ newPage: async () => page }),
        close: async () => { mark("close"); if (fault === "cleanup") fail("secret-marker"); },
      }),
    },
    installedChromeExecutable: () => "fixture",
    startProtectedLogin: async () => {
      mark("human");
      if (fault !== "success") fail("unexpected human login");
      return { cancel: async () => mark("cancel"), dispose: () => mark("dispose") };
    },
  }).catch(error => {
    if (fault === "lost") process.exit(1); // Receipt committed, IPC reply lost.
    throw error;
  });
} });
