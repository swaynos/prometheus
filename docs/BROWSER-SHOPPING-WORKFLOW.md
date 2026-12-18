# Product-to-cart workflow: manual checkout

## Purpose

Use this procedure to verify a product and make an approved cart change.
The user reviews the cart and checks out independently. Managed interactive task
browsing is unsupported.
It uses `prometheus-browser` tools rather than an automated retailer integration.

Before work, select the backend, mode, authentication, and recording under the browser reference and applicable policy.
Use a dedicated automation profile.
Before changing a real cart, obtain explicit approval for the exact product, variant, quantity, and intended change.

## Authentication and manual review

Use automatic managed browser routing. Existing authentication is preferred.
Human login uses a separate ordinary Chrome window without prior debugging.
Leave that window open and confirm once. Then enable remote debugging and
approve Chrome's native connection request. The helper captures the live session
and verifies independent restoration before it releases the login browser.
Do not complete the cart task in the login window.

A server-persisted cart may be available when the user signs in independently in
their own browser. A session-only cart may not be transferable. Report that limit;
do not promise a cart handoff or convert the headless task into a visible browser.

Do not export storage, cookies, or credentials.
When a proxy is configured or user-requested, never bypass it to direct routing.
A session generation pins one configured endpoint, not a guaranteed exit IP.

## Cart procedure

1. Obtain the exact product URL, variant, quantity, and approved cart change.
   Record the selected backend, mode, and session.
2. Navigate with a bounded timeout.
   Stop on HTTP 401/403, proxy failure, managed challenge, or unverified navigation.
   This includes challenge pages with HTTP 200.
   Check `retryable` and `lastDenial.suggestions` in `browser_status`: retry after changing settings (including `browser_rotate_proxy`) if `retryable: true`; stop and report if `retryable: false`. When a proxy is configured or user-requested, never bypass it to direct routing.
   Paid CAPTCHA support does not authorize bypass of managed challenges.
   See [CAPTCHA coverage and disclosure](BROWSER-2CAPTCHA.md).
3. Inspect `browser_status`, `browser_snapshot`, and `browser_interactive_elements`.
   Where useful, inspect visible DOM records through `browser_extract`.
4. Compare the final origin and product identity with the request and visible product details.
   `https://shop.example/product/fixture-item-001` is a synthetic example, not a real storefront.
   Inspect current content, stock, controls, and redirects.
5. Use JSON-LD only as supporting evidence; it is optional and can be stale or inconsistent.
   Do not rely on hidden JSON-LD alone, infer stock from a missing offer, or assume its structure.
   If identity, availability, variant, price, or offer data conflict or remain unclear, stop and ask.
   Use `browser_evaluate` only for permitted, non-secret product metadata.
   If the context contains saved authentication, the runtime disables this tool.
   Never extract authentication data.
6. Require clear, visible in-stock evidence for the requested variant.
   Require a visible, enabled purchase control.
7. Inspect controls again.
   Select the requested variant through `browser_select_option` or a visible control.
   Set the requested quantity through `browser_fill` or an observed quantity control.
8. Inspect the updated controls to verify the selected variant, quantity, availability, and enabled state.
   Do not substitute variants or quantities.
   If you cannot establish the required state, stop.
   Fixture selectors are examples, not storefront selectors.
9. Where supported, inspect the current cart before adding anything.
   Compare every item, variant, and quantity with the required final cart.
   If the cart is already exact, do not add again.
   If extra items or an unclear baseline prevent verification, stop and ask.
   Do not remove or change items without approval.
10. Immediately before adding the item, record intent.
    Include the product, variant, quantity, baseline, and one authorized click.
11. Click once through `browser_click`.
    Where available, use a bounded expectation for a fresh page change.
    A response or confirmation alone does not prove cart contents.
12. After timeout, cancellation, connection loss, or an unknown result, mark the outcome **unknown**.
    Do not replay the action.
    Inspect the original page first.
    Then inspect the cart through visible controls, if safe.
    Reject duplicate or otherwise incorrect cart contents.
    If the result remains unresolved, stop and request human review.
13. A retry requires a new explicit decision and authorization based on the inspected state.
    Do not assume idempotency or remove duplicates without permission.
14. Navigate to the cart through observed controls.
    Inspect every line and quantity.
    Confirm the exact product, variant, quantity, and absence of unexpected lines.
    If evidence is unavailable or conflicting, report the result as unverified.
15. Stop automation and explain how the user can review the cart independently.
    Cart approval does not authorize checkout.
    Never automate checkout, payment, or order placement.

One browser click does not guarantee one server request.
After connection loss, Chromium or the transport can repeat a request, including POST.

## Managed task handoff and handback

`browser_takeover` and `browser_handback` are not supported in managed catalogs.
Only the login ceremony presents a visible window. Do not open a headed task
browser to complete checkout or to work around a failed authenticated task.
Manual review does not prove checkout or order completion.

## User-selected external CDP browser

A stored CDP endpoint is not used for managed tasks or login. The native adapter
does not attach to personal Chrome. Separate explicitly selected backends remain
subject to their own procedures and the shared resource-selection safeguards.
Do not start or reconfigure another backend to bypass denial.
Never automate checkout, payment, or order placement.

## Verification

```sh
node --test tests/integration/browser_shopping_workflow.test.mjs tests/integration/browser_managed_mcp.test.mjs
```

The cart test uses synthetic server-backed cart data.
The managed routing tests verify that interactive task tools are absent.
**No real storefront cart or checkout has been qualified.**
Neither test qualifies live retailer layout, real stock, a real proxy provider, or manual checkout.
