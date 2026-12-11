# Sample source plugin

A runnable, dependency-free source plugin for the session source watcher. Its
"provider" is `records.json` in the plugin's state directory, so it works
without network access or real credentials. Use it to learn the
[plugin protocol](../../docs/plugin-api.md), as a starting point for your own
plugin, and to try plugins in an isolated watcher.

It provides one source type, `sample-record`, for URLs such as
`sample://records/one`, with two read units:

| Unit | Category | Model | Shows |
| --- | --- | --- | --- |
| `fields` | `state`, `fields` | snapshot | A cheap `updated` check that returns `unchanged` |
| `notes` | `comments` | delta | Cursor-based reads, a periodic full reconcile and `partial` results when the call allowance runs out |

Structured reads return `issue` v1 evidence with a `sample.record` v1
extension (`schemas/sample-record.extension.json`). The plugin also answers
`cancel`, reports `account.state` and implements interactive commands with a
credential lock.

It implements every optional feature, declared in `initialize`'s
`capabilities`: `accounts.describe`, a daemon-driven `authorize` with a
simulated device code (approved after 200 ms), `hints` from each record's
`updated` time, `sources.changed` when `records.json` changes, and own-change
marking (`actorIsSelf` on the signed-in account's notes, `keepOwnUrgency` on
its own close). Raising a record's priority to `blocker` sets per-item
`urgency: "immediate"` when the daemon announces `itemUrgency`, and the
manifest caps agent watches at two weeks with `maxExpiryS`. Deleted notes are
passive (`removedUrgency`), and the status counts every known note from
`itemContext`, including notes a delta read did not return.

## Try it in an isolated watcher

Use a dedicated state directory, never your normal one:

```sh
export SSW_STATE_DIR="$(mktemp -d /tmp/ssw-sample.XXXXXX)"
npx ssw plugin check examples/plugin-sample          # manifest and protocol checks
npx ssw plugin install examples/plugin-sample
npx ssw plugin run sample seed                       # writes records.json
npx ssw plugin run sample connect --account me       # "signs in"
npx ssw plugin check examples/plugin-sample --url sample://records/one \
  --state-dir "$SSW_STATE_DIR/plugin-state/sample"   # full conformance run
```

Run `npm run build` first so `npx ssw` uses this checkout. Then watch
`sample://records/one` from a session, or with `ssw add`, and change the record:

```sh
npx ssw plugin run sample note one "Please review"   # a new note
npx ssw plugin run sample close one                  # the terminal state
npx ssw plugin run sample disconnect                 # shows the sign-in gap
npx ssw plugin run sample connect --account me       # reads resume
```

You can also edit `records.json` directly. A record with `slowMs` simulates a
slow provider, for trying deadlines and cancellation.

## Files

| File | Purpose |
| --- | --- |
| `plugin.json` | The manifest: source type, units, categories, cadence, budget, evidence |
| `main.mjs` | The plugin: interactive commands when `SSW_PLUGIN_MODE=interactive`, otherwise the JSON-RPC protocol on stdin/stdout |
| `schemas/sample-record.extension.json` | The evidence extension's JSON Schema |

The watcher's test suite runs the conformance suite, an end-to-end daemon run
and the `ssw plugin` commands against this plugin (`test/plugins.test.ts`).
