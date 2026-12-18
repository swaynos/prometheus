// Historical closed-profile fixture only. New live-login tests exercise the
// normal production entrypoint separately. No production environment switch
// can opt a new login back into the obsolete closure-based workflow.
import { fork } from "node:child_process";
import { pathToFileURL } from "node:url";
const helper = await import(pathToFileURL(process.env.PROMETHEUS_TEST_BROWSER_SERVER).href);
const observeLoginAccount = async page => await page.locator("#private-task").isVisible()
  ? { state: "verified", accountDigest: "synthetic-recovery-account" } : { state: "logged-out" };
try {
  const code = await helper.main(process.argv.slice(2), {
    fork: (_file, args, options) => fork(import.meta.filename, args, options),
    serveLogin: opts => helper.serveClosedProfileLogin(opts, { observeLoginAccount }),
  });
  if (code !== null) process.exit(code);
} catch (error) { console.error(error.message); process.exit(1); }
