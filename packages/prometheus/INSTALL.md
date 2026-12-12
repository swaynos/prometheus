# Install and manage Prometheus

Prometheus is an OpenCode V2 server plugin. Its commands, tools, and bundled
skills are one installation. The optional managed browser is a separate
integration; installing this plugin does not install browsers, proxies, or MCP
servers. Browser setup is documented in the repository's
`docs/BROWSER-OPERATIONS.md`.

Requires stable OpenCode >=2.2.1 <3 and Node >=22.22.2 <25. Preserve unrelated
OpenCode configuration and existing user skill definitions.

## Release installation

Use a published `prometheus-v<version>` Git tag after it appears on
https://github.com/swaynos/prometheus/releases. For example, once
`prometheus-v0.2.0` is published:

```sh
opencode plugin add 'github:swaynos/prometheus#prometheus-v0.2.0::path:packages/prometheus'
opencode plugin list
```

OpenCode's native plugin manager installs global package plugins. For
project-only use, put the same target in the project's `opencode.jsonc`:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    "github:swaynos/prometheus#prometheus-v0.2.0::path:packages/prometheus"
  ]
}
```

The Git subdirectory syntax is supported by current OpenCode V2 documentation.
The automated package smoke test validates the extracted archive and plugin
registration, not the hosted Git installation path; qualify that path on the
target OpenCode version before declaring a release supported.

There is no npm publication yet: the package intentionally remains private.
Do not use `opencode plugin add opencode-prometheus` until npm publication is
explicitly announced.

## Verify installation

1. Run `opencode plugin list` and confirm Prometheus is loaded without errors.
2. In a session, confirm `/spike` and `/grill-me` are available.
3. Confirm both `project-check-in` and `delivery-plan` appear in skill discovery.
   Mention `@delivery-plan` and request instruction loading only if you do not
   want a plan yet. Mention `@project-check-in` to confirm check-in loading. In Plan, request a
   chat-only update if you do not want any files saved.
4. Confirm `prometheus_record` and `prometheus_verify` are available through
   OpenCode's tool discovery. Verification itself is not an installation test:
   it requires an explicit candidate and appropriate native permissions.

Use `/reload` if needed. Never copy bundled skills into the global skills
directory: the plugin registers them and preserves existing same-ID definitions.

## Updates and rollback

```sh
opencode plugin check
```

Pinned tags and full commit hashes do not advance through `plugin update`.
For a release upgrade, replace the old target with the new published tag.
For a CLI-managed global installation:

```sh
opencode plugin remove 'github:swaynos/prometheus#prometheus-v0.2.0::path:packages/prometheus'
opencode plugin add 'github:swaynos/prometheus#prometheus-v0.2.1::path:packages/prometheus'
```

These are example versions, not a claim that either release exists. Read the
release notes first, avoid switching during active verification, and verify
installation afterward. Roll back by reversing the targets. For project
configuration, edit the existing entry rather than adding a second copy.

For an opt-in development channel:

```sh
opencode plugin add 'github:swaynos/prometheus#main::path:packages/prometheus'
```

A branch target follows updates: OpenCode checks on startup and every 24 hours.
Use `opencode plugin update` to request updates to eligible package targets.
Do not install development and stable targets together. A local path is
manually maintained and is not updated by the package manager.

## Remove

For a global CLI-managed installation, run `opencode plugin remove` with the
exact configured target. For a local or project installation, remove its
`plugins` entry from the corresponding config. Check for other global/project
entries if the plugin still loads, then use `/reload` if needed.

Unloading removes plugin registrations, including its bundled skills. It does
not delete saved Markdown check-ins, user-defined skills, or historical records.
Do not delete OpenCode's database or browser authentication to uninstall this
plugin. Removing the separate browser integration is a separate operation.

## Archive or offline deployment

Download the release `.tgz` and `SHA256SUMS` from the same trusted release.
Verify its checksum before extraction (`shasum -a 256` on macOS or
`sha256sum -c SHA256SUMS` on Linux). A checksum is an integrity check, not a
publisher signature.

Extract into a new, empty version-specific directory, never over an existing
installation. Inside the extracted `package/`:

```sh
npm install --omit=dev --ignore-scripts
```

Dependency installation needs registry access unless dependencies are already
available in a trusted local cache. Register the absolute extracted package
directory in OpenCode's `plugins` array. Switch that entry to upgrade or roll
back; keep the previous directory until verification passes. Archive targets
are not accepted by `opencode plugin add`.

## Maintainer release procedure

1. Update `package.json` and its lockfile together when changing versions.
   Add a matching section to `CHANGELOG.md`. Keep the package's `LICENSE`
   identical to the repository license.
2. Run:

   ```sh
   npm ci --ignore-scripts
   npm test
   npm run test:install
   npm run test:native
   ```

   Run these from `packages/prometheus`. The install test packs the package,
   installs production dependencies into a fresh temporary directory, imports
   the installed entrypoint in a fresh process, and checks command/tool/skill
   registration and cleanup. It uses a fixture context, not a live model or
   OpenCode server. Native tests separately exercise OpenCode integration.
3. Push a `prometheus-v<version>` tag matching `package.json`. The package
   workflow runs unit and clean-install checks, builds a `.tgz` and checksum,
   and creates a **draft** GitHub release. Ordinary main-branch builds upload
   artifacts but do not publish a release.
4. Review the draft, perform a clean native Git-target install, verify features,
   and test removal and rollback on the supported OpenCode version. Record
   results and any limits in the release notes; publish the draft only after
   passing. Do not move a published tag; cut a new version for fixes.

See https://opencode.ai/docs/plugins for native plugin lifecycle behavior.
