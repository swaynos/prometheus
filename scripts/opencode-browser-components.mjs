// Runs inside the page. Return only fixed component identifiers, never account
// text, avatar URLs, input values, cookies or storage. References are a routing
// hint, not proof of identity or task access.
export function observeAuthenticationComponents() {
  const visible = element => {
    if (!element || element.closest('[hidden], [aria-hidden="true"]')) return false;
    const style = getComputedStyle(element);
    const rect = element.getBoundingClientRect();
    return style.display !== "none" && style.visibility !== "hidden" &&
      style.visibility !== "collapse" && style.opacity !== "0" && rect.width > 0 && rect.height > 0;
  };
  const components = [];
  // Recognize leaf labels without retaining or returning their contents. This
  // also covers applications whose login affordance is a span, not a button.
  for (const element of document.querySelectorAll("button, a, span, [role=button]")) {
    if (element.children.length || !visible(element)) continue;
    const label = (element.textContent || "").trim().replace(/\s+/g, " ").toLowerCase();
    if (/^(log in|login|sign in)$/.test(label)) components.push("login-control");
    if (/^(log out|logout|sign out)$/.test(label)) components.push("logout-control");
  }
  // Avatar plus two short summary rows matches the supplied nested account
  // component without depending on generated classes, username, tier or URL.
  // Bound the region; never treat a whole page, article or form as an account.
  for (const image of document.querySelectorAll('img[draggable="false"]')) {
    if (!visible(image)) continue;
    let region = image.parentElement;
    for (let depth = 0; region && depth < 6; depth++, region = region.parentElement) {
      if (region.matches("body, main, article, form, [role=main]")) break;
      const descendants = region.querySelectorAll("*");
      if (descendants.length > 50 || region.querySelectorAll("img").length !== 1) break;
      const rows = [...region.querySelectorAll("span")].filter(element =>
        element.children.length === 0 && visible(element) &&
        (element.textContent || "").trim().length > 0 && (element.textContent || "").trim().length <= 80);
      if (rows.length >= 2 && !region.querySelector("input, textarea")) {
        components.push("account-avatar-summary");
        break;
      }
    }
  }
  return { origin: location.origin, url: `${location.origin}${location.pathname}`, components: [...new Set(components)] };
}

export function normalizeAuthenticationComponents(value) {
  const supported = ["login-control", "logout-control", "account-avatar-summary"];
  return supported.filter(component => Array.isArray(value) && value.includes(component));
}
