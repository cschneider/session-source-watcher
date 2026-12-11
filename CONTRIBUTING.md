# Contributing

The repository contains the first release of the watcher and its design.
Discuss behavior and harness contracts before adding a source or integration,
and read [Writing adapters](docs/adapter-guide.md) before building one.

## Development

Use Node.js 22.13 or later. The daemon stores its state with the built-in
`node:sqlite` module, which prints an experimental warning; the npm scripts
silence it.

```sh
npm ci
npm run typecheck
npm test
npm run test:e2e
```

Install from the public npm registry so `package-lock.json` references only
public URLs. Add focused tests when implementing behavior. Keep the core independent of
harness SDKs and validate external data at runtime.

### Builds

| Command | Output | Used by |
| --- | --- | --- |
| `npm run build` | `dist/`: `tsc` output of `src/`, one module per file | The `ssw` command (`npx ssw` in a checkout) |
| `npm run package:copilot` | `dist/copilot-plugin/`: `extension.mjs` and `ssw.mjs`, each one esbuild bundle without `node_modules` | The Copilot extension, `install:copilot`, `test:e2e`, `test:live` |
| `npm run package:opencode` | `dist/openchamber-extension/`: OpenCode plugin, bundled `ssw.mjs`, OpenChamber panel and service | Standalone OpenCode and the OpenChamber extension |
| `npm run install:copilot` | The bundle copied to `~/.copilot/extensions/session-source-watcher/` | Local use with the Copilot CLI |
| `npm run schemas` | `schemas/`: JSON Schemas and the OpenRPC document of the plugin protocol and evidence kinds | Plugin authors and receivers |

The extension bundle leaves `@github/copilot-sdk/extension` external, because
Copilot provides the SDK to its extensions. `ssw.mjs` holds the command line
and the daemon; the extension starts it with `node ssw.mjs daemon`. npm
package publication is disabled.

### Tests

| Command | Scope | Cost |
| --- | --- | --- |
| `npm run typecheck` | Source and tests, without output | Seconds |
| `npm test` | `test/*.test.ts`: core logic, the GitHub source against a fake HTTP API, the daemon over its real socket with a fake clock, source and adapter (`test/helpers.ts`), source plugins with the sample and a scripted fixture plugin (`test/fixtures/plugins/`), the schema drift check, and the Copilot adapter's tracker and write extraction | Seconds |
| `npm run test:e2e` | The packaged extension and bundled daemon against a stub SDK and a fake GitHub API (`test/e2e/`) | Seconds |
| `npm run test:browser` | The real Watches panel with synthetic watch data in headless Chromium; checks controls, links, light/dark styling and narrow layout | Seconds |
| `npm run test:live` | The packaged extension in real Copilot sessions (`test/live/`, see below) | About 20 minutes and AI credits |
| `npm run test:opencode` | The package in a real OpenCode server with disposable storage and local synthetic providers | About a minute, no AI credits |

`npm test` compiles into `.test-build/` and runs Node's test runner. To run
selected tests:

```sh
npx tsc -p tsconfig.test.json
node --disable-warning=ExperimentalWarning --test --test-name-pattern="PacketTracker" ".test-build/test/**/*.test.js"
```

Install the browser once with `npx playwright install --only-shell chromium`
before running `npm run test:browser` locally. No Copilot session or GitHub
credentials are needed.

The `Build and test` workflow (`.github/workflows/ci.yml`) runs `npm ci`,
`typecheck`, `test`, `test:e2e` and `build` on macOS, the main platform, and
on Linux, with Node.js 22.13, the oldest supported version. It runs for every
pull request and every push to `main` and reports the `Build and test / macOS`
and `Build and test / Linux` checks on the pull request. Both are required
before a pull request can merge into `main`. The Linux check also runs the
Watches panel browser test and links its light and dark screenshots in the run
summary. Set `WATCHES_SCREENSHOT_DIR` to save those screenshots locally.
CI needs no secrets and never runs
`test:live`. Run the same commands locally before pushing, and run
`npm run test:live` when a change depends on Copilot runtime behavior, such
as message delivery, hooks or session events.

### Source plugins and schemas

The plugin protocol and the evidence kinds are defined once, in
`src/plugin/protocol.ts` and `src/core/evidenceKinds.ts`. After changing
either, run `npm run schemas` and commit the regenerated `schemas/`;
`npm test` fails while the committed files differ (`npm run schemas:check`
checks the same). Keep [the plugin API](docs/plugin-api.md) and
[evidence kinds](docs/evidence-kinds.md) in step with the definitions.

`examples/plugin-sample/` is the reference plugin. `npm test` runs the
conformance suite (`ssw plugin check`), a daemon run and the `ssw plugin`
commands against it, and drives the process host's failure handling with the
scripted fixture plugin. To try a plugin by hand, use a dedicated
`SSW_STATE_DIR`, as the [sample's README](examples/plugin-sample/README.md)
shows; never install test plugins into your normal state directory.

A release that changes the protocol or an evidence kind follows the
versioning rules in the [plugin API](docs/plugin-api.md#versioning): additive
optional fields keep the version, anything else increases it, and the previous
version stays supported for at least one release. Check the generated schemas
in the release candidate and run the conformance suite against the sample.

### State database migrations

`src/store/schema.ts` holds the ordered migrations of the daemon's `state.db`; `PRAGMA user_version` is
the schema version. Each migration records the minimum compatible schema in the `meta` key
`schema.minimum`. A release opens a database at a newer schema without migrating it, as long as that
minimum is not above the schema it knows, and ignores the columns and tables it does not know. So
going back one release after an upgrade keeps working.

Keep migrations additive and list their version in `ADDITIVE`: add tables, indexes and columns
that are nullable or have a default, and backfill them. Code names its columns in every `INSERT`.
A migration that drops, renames or retypes something, adds a `NOT NULL` column without a default,
or changes what existing values mean is not additive: leave it out of `ADDITIVE`, so it raises the
minimum to its own version and older releases refuse the database with a message to update. Say so
in the release pull request. `test/migration.test.ts` checks both cases.

### Development overrides

| Variable | Effect |
| --- | --- |
| `SSW_STATE_DIR` | State, socket and logs in this directory instead of the per-user default; isolates a test daemon |
| `SSW_GITHUB_TOKEN` | Token for GitHub reads instead of `gh auth token` |
| `SSW_GITHUB_API_BASE` | GitHub API base URL, for a fake API |
| `SSW_DAEMON_COMMAND` | Command the extension runs to start the daemon, as a JSON array or a space-separated string |
| `SSW_DEBUG_LOG` | File for a JSON Lines trace of the extension's hooks, sends and reports; it records hook payloads, so keep it off in normal use |

## Live Copilot checks

`npm run test:live` runs the Copilot extension in real Copilot sessions and
checks delivery into an idle session, `clientTurnId` on enqueued messages,
low importance for a comment by the watching account, completion in Autopilot
and recovery after the runtime is killed. It runs real model turns, so it costs
AI credits and takes about 20 minutes. It needs a signed-in Copilot CLI with
extension support and the Copilot SDK, which is not a dependency:

```sh
npm install --no-save @github/copilot-sdk
npm run test:live                 # idle, ownChanges, autopilot, restart
npm run test:live -- restart      # selected scenarios
```

The harness drives the session through the SDK, serves a scripted GitHub API
and puts a fake `gh` on the path, so nothing reaches GitHub. It sets
`SSW_DEBUG_LOG` to trace the extension's hooks, sends and reports, then
asserts against that trace, the daemon store and the session's event log.
Run only the branch delivery and reconnect scenario with `npm run test:live -- branch`.
It verifies a silent baseline, exact old/new head SHAs and comparison URLs in
delivered messages, and persistence without replay after reconnecting.
The live harness uses a temporary `COPILOT_HOME` and watcher state directory;
provide Copilot authentication to the subprocess through its supported
environment credentials if needed. It does not test the Desktop UI.
`COPILOT_CLI_PATH` selects the CLI binary; `SSW_LIVE_KEEP=1` keeps the
scratch directory. GitHub MCP tool payloads, Protected Mode and the Copilot
app stay manual checks.

### Releases

Review the source diff and pass the required CI checks before tagging a release.
For changes to the Copilot bundle, build a candidate with `npm ci` and
`npm run package:copilot` from a clean checkout of the exact PR head. Record
the commit SHA with the smoke-test result. Test the candidate in the consuming
Copilot host with separate watcher state; exercise loading, delivery and
reconnect for changes that affect those paths. Fix findings on the source PR
and rebuild the candidate without publishing a tag.

Set `version` in `package.json` in the pull request and run `npm run package:harness`, which
rebuilds the committed `harness/` packages and the `openchamber` manifest in `package.json`.
`main` is the development branch. `release` (stable) and `next` (preview) are the only install
channels: OpenChamber installs the repository root and
the Copilot marketplace installs `harness/copilot`, so `harness/` changes only in release pull
requests. After merge, check that
the commit to be tagged has the same tree as the verified candidate; if it
differs, rebuild and repeat the relevant checks on that commit. Push
`v<version>` on the verified merge result. The `Release` workflow checks that the tag
matches, runs the tests, checks that `harness/` matches the build (`npm run package:harness:check`),
moves `release` and `next` to the tag and publishes `extension.mjs`, `ssw.mjs`,
`copilot-plugin.tar.gz`, `openchamber-extension.zip` and `SHA256SUMS` as a GitHub release. npm package
publication stays disabled. A release candidate updates `next` only.

## Changes

Use feature branches and pull requests with plain Conventional Commits subjects.
Do not commit directly to `main`.

Use synthetic examples. Do not publish credentials, private URLs, customer data,
source evidence, real session identifiers or employer-confidential material.
Verify licensing before introducing dependencies or copied code, and preserve
required notices and attribution.

Contributions are provided under the repository's Apache License 2.0.
