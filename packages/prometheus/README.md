# OpenCode Prometheus package

Use Prometheus to investigate questions, clarify decisions, and verify candidates with OpenCode V2.
It provides `/spike`, `/grill-me`, `prometheus_record`, `prometheus_verify`, and the `project-check-in` and `delivery-plan` skills under the [GPL-3.0-only license](LICENSE).

## Compatibility and installation

Use stable OpenCode **>=2.2.1 <3.0.0** and Node **>=22.22.2 <25**.
The package pins `@opencode/plugin` and `@opencode/client` to `2.2.1`.

For releases, upgrades, rollback, and removal, use the [installation guide](INSTALL.md).
Bundled skills install and update with the plugin, not separately.

For development from a local checkout:

1. From the repository root, install dependencies:

   ```sh
   npm ci --prefix packages/prometheus --ignore-scripts
   ```

2. Add the package path to `opencode.json` or `opencode.jsonc`:

   ```jsonc
   {
     "$schema": "https://opencode.ai/config.json",
     "plugins": ["/absolute/path/to/prometheus/packages/prometheus"]
   }
   ```

3. If necessary, run `/reload` in OpenCode. Check that `/spike` and `/grill-me` are available.

The package includes both skills under `skills/<id>/SKILL.md` and registers them with OpenCode when the plugin loads. No separate copy or skills configuration is needed. Unloading Prometheus removes its registrations, not saved plans or check-ins. Existing user or project definitions take precedence independently, including definitions hidden from automatic invocation.

## Delivery plans

After settling on a direction, ask:

```text
@delivery-plan Pull our decisions and feedback into one complete delivery plan.
```

The skill reviews the relevant discussion and project evidence, challenges
material gaps, and plans backwards from the intended outcome. It covers the
necessary implementation, integration, delivery, and verification work without
adding unrelated infrastructure. It distinguishes requirements from proposals
and defines how to measure completion without inventing approved thresholds.

Use it for finalizing or revising a full plan, not brainstorming, short
explanations, status updates, summary-only requests, or implementation.
A consequential contradiction prompts a focused question rather than a
misleading execution-ready goal. Routine engineering decisions do not require
extra approval.

```text
@delivery-plan Incorporate the offline requirement and replace the cloud backend.
Keep the accepted migration and rollback requirements. Give me the full revised plan.
```

An execution-ready plan ends with a `Goal` section containing a copyable
`/goal` prompt in no more than three paragraphs. That prompt states the outcome,
measurements, and essential constraints without replacing the full plan or
introducing new requirements. Nothing follows it. The skill prints the prompt;
it never invokes `/goal` or starts implementation.

Plans appear in the conversation. Request a Markdown copy if needed; native
permissions and planning-directory restrictions still apply. If saving is
blocked, the skill explains why rather than finding a bypass. It reports a
saved path only after verifying the write. When handing off to another session,
provide the full plan or its verified saved path along with the goal. A new
session does not automatically receive this conversation.

The builder may revise implementation methods while preserving the objective,
explicit constraints, and acceptance conditions. `/spike` and `/grill-me` can
precede planning, and `project-check-in` can report progress afterward; none is
a mandatory stage. Planning itself does not authorize tests, paid trials,
delegation, configuration changes, deployment, or publication.

## Project updates

Ask for a project check-in or project update, or mention `@project-check-in`. The skill answers four questions in order:

1. What is the goal?
2. Where do we measure against that goal?
3. What remains against the goal?
4. How do we measure what remains?

It names measurement sources and separates verified results from plans, unknowns, and untested work. When permitted, each run saves a new `YYYY-MM-DD-HHMMSS-project-check-in.md` using the user's local time and chosen or established documentation location. Numeric suffixes prevent collisions. On request, it appends a uniquely timestamped section to an existing Markdown file. Earlier check-ins are preserved. The skill does not start project work or change task or reminder state.

The skill does not run tests, builds, project commands, or application code to produce a check-in. It reports existing evidence and describes how to measure unverified work. In Plan, read-only, or permission-denied contexts, it must not try another tool, agent, path, or method to bypass the restriction: it provides the update in the conversation when possible and clearly says it was not saved. If the project, destination, or local time zone is unclear, it asks rather than guessing. It reports a saved path only after the write succeeds and the resulting content is verified.

For archive installation, checksum verification, and release management, see the [installation guide](INSTALL.md).

## Commands and tools

- `/spike <question>` investigates with permitted native tools in the current session.
- `/grill-me [instructions]` helps resolve decisions that affect the result or permitted work.
- `prometheus_record` stores or reads records without executing work.
- `prometheus_verify` requests independent verification without starting a goal or repair loop.

### Record inputs

| Action | Data |
| --- | --- |
| `finding` | `{ observations, interpretation, limitations, outcome: "supported" \| "disproved" \| "inconclusive" }` |
| `decision` | `{ decision, rationale }` |
| `status` | `{}` |

### Verification inputs

| Action | Data |
| --- | --- |
| `start` | `{ criteria: [{ id, description, validator? }] }` |
| `report` | `{ verificationID, results: [{ id, status: "pass" \| "fail" \| "unresolved", explanation, evidence: [{ messageID, toolCallID }] }] }` |
| `status` | `{ verificationID? }` |

`start` requires Build, `subagent` permission, and `read` permission.
See the [runtime reference](../../docs/PROMETHEUS.md) for manifest exclusions, evidence rules, and interruption behavior.

## Migration from 0.1

1. Stop active v0.1 controller runs.
2. Install v0.2.
3. Remove obsolete `stateDirectory`, `limits`, and `protectedPaths` plugin options when convenient.
4. Start new work with native prompts or native `/goal <objective>`.
5. To inspect historical v0.1 SQLite records, run this read-only command from the repository root:

   ```sh
   node packages/prometheus/src/admin.mjs inspect /absolute/path/to/legacy/state
   ```

## Verification commands

Run these commands from the package directory:

```sh
npm test
npm run test:native
npm run test:install
npm run qualification:catalog
```

See the [verification guide](../../docs/VERIFICATION.md) for required scenarios and live-model procedures.
