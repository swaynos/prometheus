// Offline only: fail closed against every origin except the synthetic .example
// fixture. This intercepts real browser traffic; it does not replace browsers.
import { createRequire } from "node:module";
import { installProtectedFixture } from "./protected_login_fixture.mjs";
const { chromium } = createRequire(process.env.PROMETHEUS_TEST_BROWSER_SERVER || import.meta.url)("playwright");
const launch = chromium.launch.bind(chromium);
chromium.launch = async options => {
  const browser = await launch(options);
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async options => {
    const context = await newContext(options);
    await installProtectedFixture(context);
    if (process.env.PROMETHEUS_TEST_REFERENCE_DENIED === "1") {
      await context.route("**/*", route => route.fulfill({ status: 403, body: "Denied" }));
    }
    return context;
  };
  return browser;
};
