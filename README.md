# Prometheus

Prometheus helps you investigate technical questions, clarify decisions, and independently verify work in OpenCode V2. OpenCode remains responsible for running tools, managing permissions, and continuing goals.

## Get started

Install Prometheus using the [package guide](packages/prometheus/README.md), then use these commands in an OpenCode session:

```text
/spike What is the safest way to migrate these settings?
/grill-me Help me decide which migration approach to use.
/goal Implement the agreed migration and verify its acceptance criteria.
```

See the [installation lifecycle guide](packages/prometheus/INSTALL.md) for
versioned releases, updates, rollback, and removal. Bundled skills install
with the plugin; the optional browser integration is installed separately.

`/spike` investigates with the tools available to your session. `/grill-me` helps resolve decisions that affect the work. Neither command starts implementation. When you are ready, give OpenCode's native `/goal` an explicit objective.

Prometheus also provides `prometheus_record` for findings and decisions, and `prometheus_verify` for independent candidate verification. Verification uses a fresh evaluator session and completed tool results; it is not an OS sandbox or an automatic repair loop.

## Project check-ins

The plugin includes the `project-check-in` skill for four-section, evidence-based project updates. When native permissions allow, it saves each check-in as a new timestamped Markdown file or appends a section when requested. In Plan, read-only, or permission-denied contexts, it provides the update in chat and says it was not saved; it does not run project checks or change task or reminder state. Existing user or project skills with the same ID are preserved. See the [package guide](packages/prometheus/README.md#project-updates).

## Delivery plans

Once you agree on a direction, mention `@delivery-plan` to get a complete,
end-to-end plan in clear technical English. It consolidates decisions and
corrections, sequences the work, and defines observable completion checks.
Each execution-ready plan ends with a copy-ready `/goal` prompt of at most three
paragraphs. The skill does not start execution. Plans appear in chat; saving is
optional and requires your request and native permission.

The skill ships with the plugin. No separate skill installation is needed.
See the [planning guide](packages/prometheus/README.md#delivery-plans) for handoff
and revision examples.

## Browser integration

The optional managed browser runs separately from Prometheus goals. See the [browser operations guide](docs/BROWSER-OPERATIONS.md) for installation, configuration, and recovery.

Managed login is site-independent. Qualification websites are test targets, not
production eligibility rules. Independent restoration checks preserve origin
isolation; uncertain account identity requires a private local human comparison
before authentication can be published.

- [Browser reference](docs/RESOURCE-SELECTION.md): settings, tools, login, and transfers.
- [Proxy setup](docs/BROWSER-OPERATIONS.md#proxy-setup-and-session-lifecycle): optional session-based routing.
- [CAPTCHA integration](docs/BROWSER-2CAPTCHA.md): optional paid solving, policy, and accounting. Each paid call requires explicit authorization.
- [Shopping workflow](docs/BROWSER-SHOPPING-WORKFLOW.md): product and cart verification with manual checkout.

## Development

Run the automated tests from the repository root:

```sh
npm run test:controller
npm run test:controller:native
npm run test:install
npm test
```

See the [verification guide](docs/VERIFICATION.md) for prerequisites and coverage, the [specification](SPEC.md) for requirements, and the [documentation index](docs/README.md) for the full reference.
