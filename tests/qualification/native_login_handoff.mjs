// Manual native-consent qualification. No real credentials, public websites,
// automatic permission approval, screenshots, recording, or personal Chrome.
// Run only when the human is ready to operate Chrome's native controls.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import https from "node:https";
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { X509Certificate, createHash, createHmac, randomUUID } from "node:crypto";

if (!process.argv.includes("--authorize-native-demo")) throw new Error("explicit --authorize-native-demo required");
if (process.platform !== "darwin") throw new Error("native settings handoff is qualified on macOS only");
const runtimeIndex = process.argv.indexOf("--runtime");
if (runtimeIndex < 0 || !path.isAbsolute(process.argv[runtimeIndex + 1])) throw new Error("--runtime requires an absolute installed runtime directory");
const runtime = process.argv[runtimeIndex + 1];
const { chromium } = createRequire(path.join(runtime, "package.json"))("playwright");
const helper = await import(pathToFileURL(path.join(runtime, "opencode-browser-login.mjs")).href);
const { startProtectedLogin } = await import(pathToFileURL(path.join(runtime, "opencode-browser-login-profile.mjs")).href);
const root = fs.mkdtempSync(path.join(os.tmpdir(), "nl-"));
fs.chmodSync(root, 0o700);
process.umask(0o077);
const cert = path.join(root, "certificate.pem"), key = path.join(root, "key.pem");
execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert,
  "-days", "1", "-subj", "/CN=127.0.0.1"], { stdio: "ignore" });
const pin = createHash("sha256").update(new X509Certificate(fs.readFileSync(cert)).publicKey
  .export({ type: "spki", format: "der" })).digest("base64");
let firstDocument, originalDocumentPreserved = false, child, accountChecks = 0;
const server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (request, response) => {
  const authenticated = (request.headers.cookie || "").includes("synthetic-login=valid");
  if (request.url === "/private") {
    response.writeHead(authenticated ? 200 : 401, { "Content-Type": "application/json" });
    response.end(JSON.stringify({ authenticated }));
    return;
  }
  if (request.url === "/login") {
    response.writeHead(302, { Location: "/account", "Set-Cookie": "synthetic-login=valid; Secure; HttpOnly; SameSite=Lax; Path=/" });
    response.end();
    return;
  }
  const nonce = randomUUID();
  if (authenticated && request.url === "/account" && !firstDocument) firstDocument = nonce;
  response.writeHead(200, { "Content-Type": "text/html" });
  response.end(`<!doctype html><title>Prometheus native handoff qualification</title>
    <button id="login-control" ${authenticated ? "hidden" : ""} onclick="sessionStorage.setItem('synthetic-memory','present'); location.href='/login'">Sign in (local demo)</button>
    <button id="account-menu" hidden>Account</button><p id="private-task" hidden>Private local fixture access</p>
    <script>window.originalDocument=${JSON.stringify(nonce)};
    if (${authenticated} && sessionStorage.getItem('synthetic-memory')==='present') {
      document.querySelector('#account-menu').hidden=false; document.querySelector('#private-task').hidden=false;
    }</script>`);
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const origin = `https://127.0.0.1:${server.address().port}`;
const config = { routing: "managed", channel: "chromium" };
fs.writeFileSync(path.join(root, "prometheus-browser.json"), JSON.stringify(config), { mode: 0o600 });
const engine = {
  executablePath: (...args) => chromium.executablePath(...args),
  connectOverCDP: (...args) => chromium.connectOverCDP(...args),
  launch: options => chromium.launch({ ...options, args: [...(options.args || []), `--ignore-certificate-errors-spki-list=${pin}`] }),
};
const attempt = randomUUID();
helper.writeProtectedResult(root, "site", { name: "site", attempt, status: "opening" });
await helper.serveProtectedLogin({
  configDir: root, name: "site", url: `${origin}/`, origins: [origin], browser: config, captureSessionStorage: true,
}, {
  chromium: engine,
  startProtectedLogin: options => startProtectedLogin(options, {
    spawn: (executable, args, options) => {
      child = spawn(executable, [...args, `--ignore-certificate-errors-spki-list=${pin}`], options);
      return child;
    },
  }),
  observeLoginAccount: async (page, { identityKey }) => {
    accountChecks++;
    const state = await page.evaluate(async () => {
      const response = await fetch("/private", { signal: AbortSignal.timeout(5000) });
      return { authenticated: response.status === 200 && sessionStorage.getItem("synthetic-memory") === "present",
        nonce: window.originalDocument, accountMenu: Boolean(document.querySelector("#account-menu")?.getClientRects().length) };
    });
    if (state.nonce === firstDocument) originalDocumentPreserved = true;
    if (!state.authenticated || !state.accountMenu) return { state: "logged-out" };
    return { state: "verified", accountDigest: createHmac("sha256", identityKey).update("synthetic-local-account").digest("hex") };
  },
});
console.log(JSON.stringify({ status: "awaiting-human", configDir: root, attempt,
  instructions: "Click Sign in (local demo), leave Chrome open, then invoke complete for this exact configuration. Enable remote debugging and approve Chrome's native connection request when shown. No real credentials are used." }));
const result = await helper.waitForLoginResult(root, "site");
const sourceBrowserExited = Boolean(child && (child.exitCode !== null || child.signalCode !== null));
const passed = result.status === "verified" && result.cleanupComplete && result.verification?.sameAccount === true &&
  result.verification.distribution === "chromium" && originalDocumentPreserved && sourceBrowserExited && accountChecks === 2;
const report = { status: passed ? "pass" : "fail", workerStatus: result.status, verification: result.verification,
  originalDocumentPreserved, accountChecks, sourceBrowserExited,
  realCredentialsUsed: false, nativeApprovalAutomated: false, runtime };
fs.writeFileSync(path.join(root, "qualification-result.json"), JSON.stringify(report, null, 2), { mode: 0o600 });
console.log(JSON.stringify(report));
if (result.status === "verified") {
  server.closeAllConnections();
  await new Promise(resolve => server.close(resolve));
} else {
  console.log("Original browser and private attempt remain available. Do not replay capture; inspect and explicitly preserve or cancel.");
}
