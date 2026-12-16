// Controlled fixture compatibility signal. Both launches remain real browsers.
// Do not rely on installed/bundled version numbers differing. The target fixture
// uses this header to model a browser-specific restoration failure.
import { createRequire } from "node:module";
const { chromium } = createRequire(process.argv[1] || process.env.PROMETHEUS_TEST_BROWSER_SERVER || import.meta.url)("playwright");
const launch = chromium.launch.bind(chromium);
chromium.launch = async options => {
  const browser = await launch(options);
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async contextOptions => {
    const context = await newContext(contextOptions);
    await context.setExtraHTTPHeaders({ "X-Prometheus-Fixture-Distribution": options.channel || "default" });
    await context.route("**/*", route => {
      const hostname = new URL(route.request().url()).hostname;
      return ["127.0.0.1", "localhost", "[::1]"].includes(hostname) ? route.continue() : route.abort("blockedbyclient");
    });
    return context;
  };
  return browser;
};
