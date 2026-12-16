// Shared, browser-free scope comparison for native permission and routing.
const SCOPE_KEYS = ["sessionID", "record", "generation", "origin", "proxySession", "proxyGeneration"];

export function fallbackScopeMatches(authentication, authorization) {
  if (!authentication || !authorization) return false;
  if (!["sessionID", "record", "generation", "origin"].every(key =>
    typeof authentication[key] === "string" && authentication[key].length > 0)) return false;
  if (!SCOPE_KEYS.every(key => Object.hasOwn(authentication, key) && Object.hasOwn(authorization, key))) return false;
  if ((authentication.proxySession === null) !== (authentication.proxyGeneration === null)) return false;
  return SCOPE_KEYS.every(key => authentication[key] === authorization[key]);
}
