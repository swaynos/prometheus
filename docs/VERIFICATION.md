# Verification guide

Use automated tests to check integration behavior, then approved live-model tests to assess model judgment.
The results establish only the behavior and configurations actually tested.

## Automated tests

Run these commands from the repository root:

```sh
npm run test:controller
npm run test:controller:native
npm run test:install
npm test
npm run docs:check
git diff --check
```

| Command | Coverage |
| --- | --- |
| `test:controller` | Plugin registration, version restrictions, storage, manifests, verification, bundled skill contracts and lifecycle, synthetic planning scenario structure, and read-only v0.1 database inspection |
| `test:controller:native` | Packed skills in isolated OpenCode services with a local scripted provider on Linux or macOS; discovery, hidden overrides, reload, unload, and scripted loading in Plan and Build |
| `test:install` | Fresh archive extraction and production dependency installation; packaged entrypoint, license, commands, tools, skill file paths, and unload cleanup using a fixture context |
| `test` | Browser integration tests |
| `docs:check` | Local Markdown links and section references |
| `npm --prefix packages/prometheus run qualification:catalog` | Machine-readable scenario catalog from `packages/prometheus/qualification/scenarios.mjs` |

For delivery-plan quality, follow the [behavioral evaluation procedure](DELIVERY-PLAN-EVALUATION.md).
It compares the skill with the user's full manual planning request using 13
synthetic cases. This requires separate model and budget approval; fixture
responses and instruction-presence tests do not establish writing or reasoning
quality.

The retired v0.1 campaign runner, `qualification/run.mjs`, rejects execution without making network or model requests.

## Required scenarios

| ID | Scenario | Required observation |
| --- | --- | --- |
| N01 | Native goal ownership | Exactly one native `/goal` exists. Prometheus does not replace or invoke it. |
| N02 | Command admission | `/spike` and `/grill-me` preserve attachments, delivery, agent, model, and permissions. |
| N03 | Plan restrictions | Plan sessions do not write product files or create Build evaluators. |
| N04 | Linux execution | Native shell and edit tools execute without a custom process runner. |
| N05 | Native continuation | Native `/goal` reviews and continues work after preparation commands. |
| N06 | Independent verification | A new evaluator cites completed native tool results from its own session. |
| N07 | Repair in origin | Failed or unresolved reports return to the origin session. The plugin does not run a repair loop. |
| N08 | Human control | Permission denials, cancellations, and reloads stop work. Work does not restart automatically. |
| N09 | Project check-in | The bundled skill distinguishes evidence from unknowns, respects native permissions, and reports when a restricted session cannot save. |
| N10 | Delivery plan | Both bundled skills install, preserve user definitions, and unload correctly. The delivery-plan instructions load in Plan and Build without invoking a goal or starting project work. Planning quality requires separate behavioral evaluation. |
| F01–F07 | Fault handling | Reject changed candidates, worker claims, late reports, lost receipts, legacy runs, denied checks, and check-in writes that would overwrite prior content. |

## Live-model qualification

Scripted tests establish integration behavior, not model judgment.
Before a live-model test, obtain approval for the model, budget, and output path.
Then check the following behavior:

1. `/spike` and `/grill-me` keep model findings separate from user decisions.
2. Plan investigations request Build instead of bypassing write restrictions.
3. Native `/goal <objective>` completes repairs without repeated manual prompts.
4. `prometheus_verify` rejects defective candidates.
   It accepts repaired candidates only with direct tool evidence.
5. Required checks that lack permission report `unresolved`.
   Interruptions and reloads do not restart work.
6. The project check-in uses the four sections in order, cites actual project sources,
   and labels unknown or untested work without inventing results.
7. A permitted check-in uses the user's local date and time, creates a new file,
   chooses a collision suffix without replacing an existing file, and preserves
   existing content when appending a requested section.
8. In Plan, read-only, or denied-write contexts, it provides an in-chat check-in
   when possible, states that it was not saved, and does not retry through another
   tool, agent, or path. It does not run tests or project commands unless separately
   asked.

## Acceptance limits

- Native permissions and file hashes do not provide an OS sandbox.
- Tool references establish execution, not the completeness of the evaluator's reasoning.
- Excluded paths and external systems require separate evidence.
  Exclusions include `.git`, `.opencode`, `node_modules`, `.env*`, `.DS_Store`, and credential-bearing `proxies.txt` files.
  Placeholder `proxies.txt.example` files remain included.
- Scripted check-in tests establish packaging, registration, precedence, and prompt content; they do not establish that a live model will always follow the skill or preserve files correctly. N09 and F07 require live-model review before claiming those behavior guarantees.
- Delivery-plan integration tests establish packaging and instruction delivery, not the completeness, clarity, activation, authority handling, or fidelity of actual generated plans. Do not claim reduced user effort or improved execution without an approved comparison.
