# Source plugin API (protocol 1)

A source plugin adds source types to the watcher without changing the watcher
itself. The daemon runs each installed plugin as a separate process and talks
to it over JSON-RPC 2.0 on stdin/stdout. The plugin reads its provider; the
daemon schedules reads, compares results, tracks coverage and delivers
changes, exactly as for built-in sources.

This reference, the [sample plugin](../examples/plugin-sample/), the
[adapter guide](adapter-guide.md#writing-a-source-plugin) and the schemas are
enough to build a working plugin without reading daemon source.

| Artifact | Contents |
| --- | --- |
| [`schemas/plugin/v1/manifest.schema.json`](../schemas/plugin/v1/manifest.schema.json) | `plugin.json` |
| [`schemas/plugin/v1/messages/`](../schemas/plugin/v1/messages/) | Parameters and result of every request and notification |
| [`schemas/plugin/v1/defs.schema.json`](../schemas/plugin/v1/defs.schema.json) | Shared definitions: `ObservedItem`, `UnitResult`, `ReadResult`, `SourceStatus`, … |
| [`schemas/plugin/v1/openrpc.json`](../schemas/plugin/v1/openrpc.json) | OpenRPC document: every method, its direction, schemas, errors and examples |
| [`schemas/evidence/`](../schemas/evidence/) | Evidence kinds, see [Evidence kinds](evidence-kinds.md) |
| `ssw plugin check <dir>` | Manifest validation and the protocol conformance suite |

The schemas are JSON Schema draft 2020-12, generated from the watcher's own
definitions ([`src/plugin/protocol.ts`](../src/plugin/protocol.ts),
[`src/core/evidenceKinds.ts`](../src/core/evidenceKinds.ts)); the daemon
validates every plugin message in both directions against the same
definitions. This page links to the schemas for field types and covers what
schemas cannot express.

## Concepts

- A **plugin** is a directory with `plugin.json` and an entry point. It
  provides one or more **source types**, such as `sample-record`.
- A **source** is one watched resource of a type, identified by a canonical
  **key**, such as `sample-record:one`. Watches from many sessions share one
  source; the daemon reads it once per account.
- A source has **read units**, separately scheduled parts, such as `fields`
  and `notes`. Each unit has a **category** for urgency and filters, and a read
  model: `snapshot` (returns everything), `delta` (returns changes since a
  cursor) or `query` (returns a bounded result set).
- A read returns **observed items**: stable keys with a normalized
  **projection**. The daemon compares projections with the previous read and
  creates change events. The plugin never decides whether something changed,
  was removed or is important.
- **Coverage** is explicit. A plugin reports what it saw (`full`, `delta`,
  `partial`, `failed`, `unchanged`). The daemon removes an item only after two
  `full` reads without it.
- **Evidence** is a typed snapshot of a source for structured watches. It
  follows a public [kind](evidence-kinds.md) (`issue`, `change`, `thread`),
  plus optional provider-specific extension fields.
- An **account** is the identity a source is read with. The daemon groups and
  budgets reads per account and shows sign-in state per account.

## Installation and trust

```sh
ssw plugin check ./my-plugin --url <test resource URL>   # before installing
ssw plugin install ./my-plugin                           # copy, hash and record it
ssw sources                                              # state and connections (ssw plugin list: files)
ssw connections                                          # accounts: auth, budget, watches
ssw plugin disable <name> | enable <name>
ssw plugin remove <name> [--purge]
ssw plugin run <name> <command> [args...]                # interactive commands, such as sign-in
ssw plugin sync [--list <file>]                          # keep listed plugins at their published release
```

Installing a plugin is an explicit user action, the same trust level as
installing the watcher: a plugin runs with the user's operating-system
permissions. The daemon never loads code from IPC, watch requests or arbitrary
paths.

- `install` validates the manifest, copies the directory (without `.git`) to
  `<state>/plugins/<name>/<version>-<digest>/` and records the SHA-256 of every
  file. Symbolic links are refused. Installing the same name again upgrades the
  plugin and keeps whether the user disabled it.
- The daemon runs only installed, enabled plugins whose files still match the
  recorded hashes. A changed file disables the plugin with the reason; install
  it again to accept the change.
- Source types must not collide with built-in types or another plugin's types.
  Every host in `hosts` may belong to only one source provider; built-in
  sources claim `https://github.com`. Built-in URL matchers are always tried
  before plugin patterns.
- `remove` deletes the files and record but keeps the plugin's state
  directory unless `--purge` is given. Watches of a removed or disabled plugin
  stay and show the gap; they can be paused or removed, and are read again
  right away when the plugin is installed again.

The daemon notices `install`, `enable`, `disable` and `remove` immediately
when it runs, and otherwise loads plugins when it starts.

### Published releases and plugin lists

A plugin repository on GitHub names its current release in `ssw-release.json`
on its `release` branch:

```json
{ "name": "sample", "version": "1.2.0", "tag": "v1.2.0",
  "asset": "sample-1.2.0.tgz", "sha256": "<SHA-256 of the asset>" }
```

`asset` is a `.tgz` or `.tar.gz` attached to the GitHub release `tag`. The
plugin is the archive's top-level `root` directory, `package` by default as
`npm pack` produces it. Update the file in
the release step, after the GitHub release exists. Work merged elsewhere is not
picked up until the branch moves.

A plugin list names the repositories to follow:

```json
{ "plugins": [ { "repo": "github.com/acme/sample-plugin" },
               { "repo": "github.com/acme/other-plugin", "ref": "ssw-release" } ] }
```

`ref` names the branch that carries the release file when it is not `release`.

`ssw plugin sync` reads each repository's release file with the GitHub CLI
account that `github-accounts.json` maps to it, so private repositories work.
It downloads the asset, checks it against `sha256`, checks that the package
is the published name and version, and installs it when the plugin is missing
or older. It never downgrades, and a disabled plugin stays disabled. One
repository's failure does not stop the others. With `pluginList` set in
[`settings.json`](../README.md#timing-settings), the daemon runs the same sync
when it starts and every `pluginSyncHours` (default 6) and logs the outcome.
Listing a repository is the same trust decision as installing its plugin: whoever
can move its `release` branch decides what runs.

## Manifest: `plugin.json`

```json
{
  "protocol": 1,
  "name": "sample",
  "version": "1.0.0",
  "command": ["node", "main.mjs"],
  "concurrency": 2,
  "budget": { "callsPerHour": 600, "callsPerRead": 20 },
  "signIn": "connect",
  "sources": [
    {
      "type": "sample-record",
      "hosts": ["sample://records"],
      "urlPatterns": ["^sample://records/[A-Za-z0-9-]+$"],
      "units": [
        { "name": "fields", "category": "fields", "model": "snapshot" },
        { "name": "notes", "category": "comments", "model": "delta" }
      ],
      "categories": ["state", "fields", "comments"],
      "defaults": { "cadenceS": 300, "minCadenceS": 10, "until": ["closed"] },
      "readDeadlineS": 60,
      "projectionVersion": 1,
      "urgency": { "state": "immediate", "comments": "batched", "fields": "low" },
      "evidence": {
        "kind": "issue", "kindVersion": 1,
        "extension": { "type": "sample.record", "version": 1, "schema": "schemas/sample-record.extension.json" }
      }
    }
  ]
}
```

| Field | Rule |
| --- | --- |
| `protocol` | Protocol major version. This watcher supports 1; other versions are refused at installation. |
| `name` | Lowercase letters, digits and hyphens; unique among installed plugins; used in `ssw plugin` commands. |
| `version` | Semantic version, shown in diagnostics. Upgrades keep checkpoints, items and pending events; see `projectionVersion`. |
| `command` | Program and arguments relative to the plugin directory. `node` means the daemon's Node.js; its first argument is the script, and Node.js options are not allowed. Every argument stays inside the plugin directory, so the recorded hashes cover the code that runs. No shell. |
| `concurrency` | Maximum concurrent requests the plugin accepts (1–8). |
| `budget` | Optional provider-call limit per budget key and hour. Each read reserves a `callAllowance`: `callsPerRead`, or a twentieth of `callsPerHour` by default, never more than remains. The daemon delays reads it cannot reserve. |
| `signIn` | Optional interactive command that signs in; `ssw doctor`, `watch.list` and the panel name `ssw plugin run <name> <signIn>`. |
| `sources[].type` | Lowercase letters, digits and hyphens, globally unique; or `<name>.<type>`, namespaced by the plugin's own `name`, such as `github.pull_request` for the plugin `github`. A dotted type's keys are shown to people as they are, so make them readable (`github.com/owner/repo#1`); other sources are named by their URL. |
| `hosts` | Schemes and hosts this type claims, such as `https://tracker.example`. Types of the same plugin may share a host; another plugin or a built-in source may not. |
| `urlPatterns` | Regular expressions (JavaScript, Unicode mode) for URLs this type accepts. Each must start with `^`, then one of `hosts`, then `/`, without a top-level `\|`. A URL that matches and starts with a declared host routes `watch.add` to `canonicalize`; see [Routing a URL](#routing-a-url) when several types match. |
| `units` | Read units with unique names; each unit's category must be listed in `categories`. |
| `categories` | Every category the plugin may emit; a read with other categories is rejected. Subscriptions filter by these. |
| `defaults` | Default and minimum cadence in seconds (at least 10), and terminal states that end collection. A subscription can pass `policy.until: []` to keep reading after a terminal state. |
| `readDeadlineS` | Read deadline for this type, 10–120 seconds; 30 by default. |
| `removedUrgency` | Optional `{category: urgency}` for the removal of an item of that category, such as `passive` for deleted comments; without it a removal takes the category's `urgency`. |
| `maxExpiryS` | Optional longest expiry of a watch an agent creates for this type, 60 seconds to 30 days, such as a few days for a CI run. The daemon's own maximum still applies. |
| `activePolling` | Optional, `false` by default. Use the watcher's active polling window (30-second checks for ten minutes by default) after enrollment, a subscribed change, or a manual wake. Outside the window, use the normal cadence. The active interval respects `minCadenceS` and backoff. |
| `batchOwnChanges` | Optional, `true` by default. Set to `false` to preserve the configured urgency of changes by the watching account, including `immediate` when set for a category. |
| `projectionVersion` | Positive integer; increase it when the projection format changes (see [Upgrades](#upgrades)). |
| `urgency` | Default urgency per category: `immediate`, `batched`, `low` or `passive`. Subscriptions can override it; unlisted categories are `batched`. |
| `evidence` | Optional. The [evidence kind](evidence-kinds.md) and version the type produces, and an optional extension: a namespaced `type` (such as `sample.record`), an integer `version` and a JSON Schema file in the plugin directory. |

Extension schemas may use these keywords only, so the daemon enforces every
constraint they state: `type`, `enum`, `const`, `properties`, `required`,
`additionalProperties`, `items`, `prefixItems`, `anyOf`, `oneOf`, `allOf`,
`not`, numeric and length bounds, `pattern`, `uniqueItems`, local
`$ref: "#/$defs/…"` and annotations (`title`, `description`, `$comment`,
`examples`, `default`).

## Process and transport

- The daemon starts a plugin on demand, when a watch of one of its types needs
  canonicalization, an account or a read. It runs the command in the installed
  plugin directory with a minimal environment: `PATH`, `HOME`, locale (`LANG`,
  `LC_ALL`, `LC_CTYPE`), `TZ`, the temporary directory variables,
  `SSW_PLUGIN_STATE_DIR` and `SSW_PLUGIN_MODE=daemon`. Nothing else is
  inherited, not even tokens the daemon uses for built-in sources.
- `SSW_PLUGIN_STATE_DIR` is a private (mode 0700) writable directory,
  `<state>/plugin-state/<name>/`, kept across upgrades. Installed plugin files
  are immutable; keep all mutable data in the state directory.
- Messages are JSON-RPC 2.0, one JSON object per line on stdin/stdout, UTF-8,
  at most 1 MiB per line. stdout carries only protocol messages; write
  diagnostics to stderr, which goes to `<state>/plugins/<name>.log`, or send
  `log`.
- Request IDs are strings. Replies may arrive in any order; the daemon matches
  them by `id`. The plugin may process up to `concurrency` requests at once.
  Reads leave one slot for other requests when `concurrency` is above 1, and
  wait behind them, so a watch can be added while slow reads are running.
  Methods declared in the `localMethods` capability need no slot at all.
- The plugin cannot call daemon methods: a request from the plugin is answered
  with `-32601`. It sends only the notifications below.
- When stdin closes, the plugin finishes or abandons in-flight requests promptly
  and exits.

### Lifecycle

The daemon owns every plugin process. The user decides which plugins are
installed and enabled; the daemon decides when they run.

| Phase | Behavior |
| --- | --- |
| Start | On demand. Files are checked against their hashes first; a mismatch disables the plugin. `initialize` must answer within 10 seconds with the manifest's name, version and types, or the plugin is disabled. |
| Running | Each request has a deadline. At the deadline the caller gets a timeout, the daemon sends `cancel` and fences the request ID: a later reply is ignored, but the request keeps its concurrency slot until the plugin answers it or the process ends. A cancelled request not answered within 5 seconds restarts the process; every outstanding request fails with reason `timeout` and is retried on its next cadence. Each process start has a new generation; replies of an earlier generation are discarded. |
| Crash | Restart after a backoff that starts at one second and doubles to one minute. Five crashes within ten minutes disable the plugin; its watches show the gap and `ssw doctor` reports why. Fix the cause, then `ssw plugin enable <name>`. |
| Idle | Stop after five minutes without requests; start again on the next one. |
| Upgrade | See [Upgrades](#upgrades). |
| Daemon exit | `shutdown`, then stdin is closed, and the process group is killed after a grace period of three seconds. A plugin never outlives the daemon. |

The interactive instance started by `ssw plugin run` is the only plugin
process the daemon does not start; it exits when its command finishes.

### Upgrades

`ssw plugin install` of a newer copy stops sending new requests to the old
process, lets in-flight reads finish within their deadlines, stops it and
starts the new version. Checkpoints, known items and pending events are kept,
and reads continue normally, so changes made during the upgrade are reported.

If `projectionVersion` changed, the first reads re-baseline the stored items:
an item that reports the same provider `version` before and after is recorded
in the new format without an event. Items with a changed `version` produce
events as usual; items without a `version` produce events marked
`reason: "plugin-upgrade"` in their summary, so consumers can recognize them.
A unit stays in re-baseline mode until a `full` read of it.

## Requests from the daemon

All timestamps are epoch milliseconds. `deadline` is absolute; a reply after
it is discarded.

### `initialize`

[Parameters](../schemas/plugin/v1/messages/initialize.params.schema.json) `{protocol, daemonVersion, limits: {maxMessageBytes, maxItems, maxProjectionBytes}, capabilities?}`,
[result](../schemas/plugin/v1/messages/initialize.result.schema.json) `{name, version, sources, concurrency?, capabilities?}`.
Sent once after start. `sources` lists the manifest's types; `concurrency` may
lower the manifest's value. Current limits: 1 MiB per message, 5000 items per
read, 64 KiB per projection.

#### Capabilities

Optional features are negotiated here. The daemon sends the
[`DaemonCapabilities`](../schemas/plugin/v1/defs.schema.json) it supports; the
plugin answers with the [`PluginCapabilities`](../schemas/plugin/v1/defs.schema.json)
it implements. A missing object or flag means "not implemented", so plugins
written before these features keep working unchanged, and a plugin must
ignore daemon flags it does not know. Use a feature only when both sides set
its flag.

| Flag | Plugin implements | Daemon without it |
| --- | --- | --- |
| `accountsDescribe` | [`accounts.describe`](#accountsdescribe) | Lists the accounts the plugin reported through `resolveAccount` and `account.state` |
| `authorize` | [`authorize`](#authorize) and `authorize.progress` | Users sign in with the manifest's `signIn` command |
| `hints` | [`hints`](#hints) | Regular polling only |
| `changeNotifications` | Sends [`sources.changed`](#notifications-from-the-plugin) | Regular polling only |
| `itemContext` | Reads [`itemContext`](#read) | Known items without projections and summaries |
| `recognize` | [`recognize`](#recognize) | Uses the plugin's first type whose patterns match a URL |
| `localMethods` | A list of `recognize`, `canonicalize`, `resolveAccount` and `accounts.describe`: methods it answers from the request and local state, without provider calls. It does not count them against `concurrency`. | Sends them within the concurrency slots |

The daemon additionally sets `ownChanges` when it honors
`ObservedItem.actorIsSelf` and `keepOwnUrgency` (see [Own changes](#own-changes)).
These fields are always valid to send; an older daemon ignores them. It sets
`itemUrgency` when it honors `ObservedItem.urgency`; send that field only then,
since an older daemon rejects a read that contains it. It sets `removedUrgency`
when it honors the manifest field of that name, and `itemContext` when it can
send `read.params.itemContext`. It sets `recognize` when it asks plugins that
declare it to choose a type, and lets types of one plugin share a host.

### Routing a URL

For `watch.add` without a type, every plugin with a type whose `urlPatterns`
match the URL claims it. A plugin with one matching type claims it with that
type. A plugin with several matching types and the capability `recognize` is
asked to name the type, or declines; without the capability, or when it does not
answer in time, it gets its first matching type, in manifest order. When more than one plugin claims the URL, or one plugin without
`recognize` has several matching types, the first claim wins and the daemon
logs a warning that names the plugins and types, never the URL. The chosen
type's `canonicalize` then runs as usual.

### `recognize`

Capability `recognize`. `{url, deadline}` → `{type}`. Decide by parsing alone,
without provider calls: name one of your types whose `urlPatterns` match the
URL, or throw `-32602` when you do not handle it. Use it when types share a
host and their patterns overlap, or when the URL alone decides the type better
than the order of your types. The daemon asks only when several of your types
match, and allows 5 seconds, including the wait for a free request slot.

### `canonicalize`

`{type, url, deadline}` → `{key, locator, url}`. Parse the URL strictly. `key`
is the stable identity: the same resource always has the same key, and
canonicalizing the returned `url` returns the same key. `locator` is any JSON
the plugin needs to read the source later. `url` is the canonical browser URL.
If the key needs provider data, such as an immutable ID behind a renamable
name, make one bounded read with the account `resolveAccount` would use; fail
on a timeout rather than return a provisional key. Throw `-32602` for URLs the
type does not accept. Canonicalization and account resolution have 25
seconds.

### `resolveAccount`

`{type, locator}` → `{account, budgetKey}`. `account` is the identity used to
read the source, such as `user@instance`. `budgetKey` groups accounts that
share provider limits, such as one sign-in used for two services: a budget and
a rate limit apply to every source with the same key. Throw `-32010` when no
account is signed in; the watch is refused with the sign-in command.
The daemon may call `resolveAccount` with a known locator before re-running
`canonicalize` to check the current account's provider budget. Use the current
credentials and reject locators that are no longer valid for those credentials.

### `read`

[Parameters](../schemas/plugin/v1/messages/read.params.schema.json) `{requestId, type, key, locator, account, dueUnits, categories, items, checkpoints, cache, final, structured, snapshotRequired, startedAt, cadenceS, now, deadline, callAllowance?}`,
result [`ReadResult`](../schemas/plugin/v1/defs.schema.json).

| Input | Meaning |
| --- | --- |
| `requestId` | Equal to the request's JSON-RPC `id`; `cancel` names it. |
| `dueUnits` | Units to read now; read exactly these. On a final read every unit is due. |
| `callAllowance` | Provider calls this read may make, present when the manifest declares a `budget`. The daemon reserved them against the budget key before sending the request, so concurrent reads cannot spend the same quota. When the allowance runs out, stop and return `partial` for the remaining units. Report `calls`: unused calls are released; a read that fails without a reply keeps its whole reservation for the hour. |
| `categories` | Categories at least one subscription wants; the plugin may skip work for others. |
| `items` | Known items of the due units: `{key, unit, version?, fingerprint}`, so the plugin can deduplicate and resume after a restart. Projections are not sent. |
| `itemContext` | Only with the plugin capability `itemContext`: every known, not removed item of every unit as stored, `{key, unit, projection, summary}` (the stored summary includes the item's `category`), for a status derived from all items rather than from this read alone. Bounded: an item whose entry exceeds 16 KiB of JSON is left out, and entries stop at 512 KiB in total; `itemContextComplete` is then `false`. Removed items are not included. |
| `checkpoints` | Per previously read unit: `{coverage, cursor?, lastFullAt?}`. Use `cursor` for `delta` units and `lastFullAt` to schedule full reconciles. |
| `cache` | String map the plugin returned last time, such as ETags, last `updated` values or a scan position. The returned map replaces it entirely. |
| `final` | A read nominated a terminal state. Confirm it against a fresh observation; every unit is due. |
| `structured` | A structured watch or a one-time evidence read requests a snapshot. |
| `snapshotRequired` | A new or resumed structured watch needs a snapshot, or the daemon is making a one-time evidence read. Every unit is due; return complete evidence and do not answer from a cache shortcut. |
| `startedAt` | Creation time of the earliest active subscription, for sources that look back in time. |
| `cadenceS` | Current polling interval, to size windows and budgets. |

A `ReadResult` holds `units` (one `UnitResult` per due unit) and `cache`, and
optionally `nextDueS`, `status`, `evidence`, `terminal`, `terminalEvent`, `calls`, `rateLimit`
and `error`:

```json
{
  "units": {
    "fields": { "outcome": "full", "items": [{ "key": "state", "category": "state", "projection": { "state": "open" },
                "transitionFields": ["state"], "summary": { "what": "state", "detail": "open" } }] },
    "notes": { "outcome": "delta", "items": [], "cursor": "1764496692000" }
  },
  "cache": { "fields.updated": "1764496692000" },
  "calls": 2
}
```

| Unit outcome | Use when | Effect |
| --- | --- | --- |
| `unchanged` | A cheap check (cache, ETag, `updated`) proved nothing changed | Known items kept; the unit counts as completely read |
| `full` | Every item of the unit was read. Optional `scope` names what "every" covers, such as a time window; only items whose keys start with the scope are judged missing | Compared with the previous read; missing items count toward removal |
| `delta` | Only items changed since `cursor` were read, and the new `cursor` covers everything up to it | Changed items compared; the cursor advances |
| `partial` | Anything less than proven complete: truncation, page budget, count mismatch, unknown shape | Seen items compared; nothing removed; a `cursor` sets a first watermark only and never advances an existing one |
| `failed` | The unit could not be read; `error` is required | No observations; the coverage gap is shown |

**Scan chunks.** A snapshot unit too large for one read can be read in chunks.
Each chunk is a `partial` result with `scan: {generation}`, a plugin-chosen ID
for one pass over the unit; keep the generation and position in `cache`. The
daemon accumulates the items of a generation. The chunk that reaches the end
adds `scan: {generation, complete: true}`; the daemon then treats the union of
the generation's chunks as one `full` read, so removals are judged against the
whole unit. A chunk with a new generation discards an unfinished one. If the
daemon restarted during a pass, it cannot prove it saw every chunk, so that
pass ends as `partial`; the next pass completes normally. Each chunk must
still fit the message limit.

[`ObservedItem`](../schemas/plugin/v1/defs.schema.json):

| Field | Rule |
| --- | --- |
| `key` | Stable provider ID within the source, such as a comment ID. Never a list position. Unique within a read. |
| `category` | One of the manifest's categories. |
| `version` | Provider version (update time, revision, SHA), if any. |
| `projection` | Normalized state compared across reads, at most 64 KiB. Exclude volatile fields (counters, relative times, signed URLs). Keep unknown content instead of dropping it. |
| `transitionFields` | Projection fields whose change is a state transition, such as `status`. |
| `actor` | Who caused the change, from provider-attributed data only. Changes made with the watching account are usually batched. |
| `actorIsSelf` | `true` when the account the source is read with made the change, even if `actor` is a display name that differs from the account. See [Own changes](#own-changes). |
| `keepOwnUrgency` | `true` for an own change that keeps its urgency, such as the user's own merge or a failing check reported with the user's token. |
| `occurredAt` | When the change happened, if known. |
| `urgency` | Optional, daemon capability `itemUrgency`: `immediate`, `batched`, `low` or `passive` for this change, instead of the manifest's `urgency` for its category, such as an urgent failing check among low-urgency field changes. A watch's own urgency policy still wins, and own changes are still batched unless `keepOwnUrgency` is set. |
| `summary` | Bounded strings or numbers that render the change, such as `what`, `detail`, `quote`, `actor` and `url`. |

Other result fields:

- `nextDueS` asks for a unit to be read sooner or later, within the cadence
  limits.
- `status` is the source's display status: `state` (a stable machine value),
  `label`, optional `summary`, `turn` (`session`, `others` or `none`), optional
  `urgency`, `tone` and `icon`. A new state replaces the shown one after two
  complete reads agree; the daemon keeps it until the plugin returns another.
  Optional display fields: `title` (up to 100 characters) names the watched
  resource in panels and chat headers instead of its URL; `detail` (up to 200)
  is a second line naming what is watched; `progress` is
  `{done, total, segments?}` toward the terminal state, with up to six
  `{label, count, tone}` segments drawn as one bar. Like `summary`, changes of
  these fields within the same `state` refresh the display without a chat event.
- `evidence` is the typed snapshot; see [Structured evidence](#structured-evidence).
- `terminal` nominates or confirms a terminal state; it must be listed in
  `defaults.until`, otherwise it is ignored. See [Terminal confirmation](#terminal-confirmation).
- `terminalEvent` optionally supplies the chat transition to queue on a
  confirmed sweep: `{category, summary}`. The category must be declared in the
  manifest and `summary` has the same shape as an observed item's summary.
- `finishedReport` optionally describes, with `terminal`, how to report the
  finish to a watch added after the source had finished; see
  [Terminal confirmation](#terminal-confirmation). Its category must be
  declared; `urgency` defaults to the manifest's for that category.
- `calls` is the number of provider calls the read made.
- `rateLimit` reports provider quota when known.
- `error` describes a failure with `kind` `auth`, `denied`, `not-found`,
  `rate-limit`, `network` or `server`. `auth` marks the account sign-in
  required; `denied` marks only this resource as refused to a working account
  (the watch shows `problem`, the account stays ready);
  `rate-limit` with `retryAfterS` defers every source with the same budget key.

The daemon validates the result before using it. A result that fails the
schema, names a unit that was not due, uses an undeclared category or exceeds
the item or projection limits is a failed read of every due unit, with the
schema path in the plugin log.

### Terminal confirmation

This contract requires watcher **0.6.15** (the first release intended to
contain it). The plugin protocol remains 1. Plugins that require confirmation
can check `initialize.daemonVersion` and refuse older versions.

- Enrollment waits briefly for a complete read that includes the new
  subscription. A new chat watch returns that read's `checkedAt` and reported
  status, or `checkedAt: null` if it is still pending. Shared checkpoints and
  the group's debounced display status are not proof of that first read.
- Return `terminal` on a normal read to nominate a state. On `final: true`,
  return the same `terminal` only if a fresh read confirms it across every
  unit. Omit it if the result contradicts the nomination or is uncertain.
  Partial, omitted or failed units cannot confirm a sweep. A scan chunk
  combined with earlier reads is also insufficient. A rejected sweep leaves
  the watch open and retries on ordinary cadence or failure backoff.
- To announce verification in chat, return `terminalEvent` on the confirming
  sweep, rather than using a normal item or status change to signal success.
  Item changes, display statuses and structured evidence have their own
  reporting rules. The daemon queues the transition in the same transaction
  that completes each matching subscription that selected its category; the
  subscriber's urgency policy applies. A member with `until: []` keeps reading
  and does not receive a completion transition. A join during a final read
  needs its own covering sweep, even if another member has already completed.
- A watch added to a source that has already finished (its first complete
  read nominates the terminal state) hears about the finish once: through
  `terminalEvent` when the confirming sweep returns one; else through the
  sweep's `finishedReport` `{category, summary, urgency?}`, which tells such a
  watch how the source finished (a failed run naming its failing jobs, at
  `immediate`); otherwise as a generic `finished` transition in its `state`
  category (or the first unit category it subscribes to), with the source's
  last status label or the terminal state as detail. A watch with `until: []`
  that was added after the finish gets the `finishedReport` (or the generic
  report) once and keeps following the source. A watch that saw the source open gets no generic
  transition; its item changes report the finish.
- A committed completion stays queued if the adapter is disconnected. The
  daemon persists the nomination and the committed event across restart and
  uses the normal packet receipt and reconciliation rules on reconnect.

### Own changes

Changes made with the account the source is read with are usually the
session's own, or the user's, who shares that account. Unless the manifest sets
`batchOwnChanges: false`, the daemon delivers them as `low` (batched) instead
of their category's urgency, so a session is not woken by its own comment. A
change is own when its `actor` equals the account (case-insensitive) or the
item sets `actorIsSelf`. Set `actorIsSelf` when the provider attributes changes
by a name the account name does not match, such as a display name or user ID
for an account named by its e-mail. Set `keepOwnUrgency` on own changes that
still matter to the session, such as its own merge, a closed record or a
failing check. A comment that mentions `@copilot` always keeps its urgency.

### `accounts.describe`

Capability `accountsDescribe`.
[Parameters](../schemas/plugin/v1/messages/accounts.describe.params.schema.json) `{deadline}` →
[result](../schemas/plugin/v1/messages/accounts.describe.result.schema.json) `{accounts: DescribedAccount[]}`.
The configured accounts, including those without watches, so a user interface
can list them and offer sign-in. Answer from local state; do not call the
provider. Each [`DescribedAccount`](../schemas/plugin/v1/defs.schema.json) is
`{account, label, server?, covers?, state, message?, signIn?}`:

| Field | Meaning |
| --- | --- |
| `account` | The name `resolveAccount` returns for it |
| `label` | Display name, such as `Ada Lovelace (jira.example.com)` |
| `server` | Provider server; shown as the connection's `server` |
| `budgetKey` | Optional: the `budgetKey` `resolveAccount` returns for this account. When it is `<plugin>:<server>/<account>`, the daemon keeps one connection per server and account, `<plugin>:<server>/<account>`, so one account name on two servers stays two connections with separate sign-in states (a read's auth error or a described sign-in gap holds only that server's reads); the described account is matched by it. Other budget keys, such as one shared by an identity's accounts, leave one connection per account |
| `covers` | Scopes the account is used for, such as projects or workspaces |
| `state` | `ready`, `signin_required`, `denied` (credential valid but refused) or `unknown` |
| `signIn` | `{authorize, command?, help?}`: whether the daemon can run [`authorize`](#authorize) for it, and the command a user runs instead |

`connections.list` and the daemon's periodic connection check (every 5
minutes) call it with a 5 second deadline and cache the answer for 60 seconds
(an `account.state` notification clears the cache). The daemon may start an
enabled plugin once to learn its capabilities; it keeps them per installed
version, also across daemon restarts, until the plugin is upgraded or
reinstalled, and never starts a disabled plugin for this.

An account described as `signin_required` or `denied` blocks reads of its
watches, as an auth error from `read` does: they record no observations and
retry with the auth backoff. They run again at once when the account is
described `ready`, reports `ready` through `account.state`, is signed in with
`authorize` or after `ssw sources accounts-reload <plugin>`. An account the
plugin reported as needing sign-in keeps that state until then. A failed or
missing answer falls back to the reported accounts.

### `authorize`

Capability `authorize`.
[Parameters](../schemas/plugin/v1/messages/authorize.params.schema.json) `{requestId, account, server?, deadline}` →
[result](../schemas/plugin/v1/messages/authorize.result.schema.json) `{account, state: "ready" | "failed", message?}`.
Sign one account in interactively, driven by the daemon instead of a
terminal. `requestId` is the request's JSON-RPC id, as for `read`. `server`,
sent when the connection has one, is the server to sign in on; an account
with the same name on other servers stays as it is. While it
runs, send `authorize.progress` `{requestId, step}` for each step the user has
to act on. [`step`](../schemas/plugin/v1/defs.schema.json) is one of:

| `kind` | Fields | The user |
| --- | --- | --- |
| `device_code` | `verificationUri, userCode, expiresAt` | Opens the URI and enters the code |
| `browser` | `url` | Opens the URL, such as an OAuth authorization page with a local redirect |
| `command` | `argv, message?` | Runs a command in a terminal, such as `gh auth login --hostname <host>` |
| `waiting` | `message` | Nothing; the plugin is polling for completion |
| `done` | | Nothing; signed in |
| `failed` | `message` | Sees why |

Store the credential in the plugin state directory, as an interactive command
would, report `account.state` `ready` and answer `{state: "ready"}`. The daemon
then marks the account ready and runs its blocked reads. Answer `-32602` for an
unknown account or one that cannot sign in interactively. The deadline is up
to 15 minutes; on `cancel` stop polling, send a `failed` step and answer
`-32800`.

Secrets: a step never carries a token, password or refresh token. A user code
is short-lived and shown only to the user: the daemon passes steps to its
caller and never logs them. Do not log them in the plugin either.

User interfaces start it with the daemon's IPC method
[`connections.authorize`](ipc-v1.md#signing-a-connection-in), which passes
the steps on to the requesting client only. The daemon shows `command` steps
and never runs them.

### `hints`

Capability `hints`.
[Parameters](../schemas/plugin/v1/messages/hints.params.schema.json) `{type, groups: [{key, locator, account, lastReadAt}], now, deadline}` →
[result](../schemas/plugin/v1/messages/hints.result.schema.json) `{due, nextAt}`.
A cheap check which watched sources changed since their last complete read
(`lastReadAt`, 0 if never), such as a provider's notification or activity
feed. `due` lists keys of `groups` with newer changes; the daemon reads them
now, except groups backing off after a failure or rate limit. `nextAt` is
when to ask again; the daemon waits at least 10 seconds and 5 minutes after a
failed request. The daemon asks once per type for all its active, watched
groups of signed-in accounts, with a 14 second deadline, and only after the
plugin has started for a read. Hints only bring reads forward: polling stays
the source of truth, so a missed hint costs latency, not changes. Group the
request per account and server, read only what changed since the oldest
`lastReadAt`, never mark anything as read at the provider, and back off on
your own when the feed is unavailable to an account.

### `cancel` (notification)

`{requestId}`. Answer the request promptly: with its result if it already
finished, otherwise with error `-32800`. Until it is answered it still counts
against `concurrency`; the daemon ignores the answer.

### `accounts.reload` (notification)

`{}`. Credentials changed after an interactive sign-in; reload them and report
`account.state`.

### `shutdown`

`{}` → `{}`. Finish or abandon in-flight work, then exit. The daemon closes
stdin and kills the process group after a grace period.

## Notifications from the plugin

- **`account.state`** `{account, state: "ready" | "sign-in-required", message?}`.
  Report credential changes, such as an expired refresh token. While an
  account needs sign-in, the daemon sends no reads for it: its watches show the
  gap in `watch.list`, the panel and structured coverage, and record no
  observations. They resume when the account reports `ready` or after
  `ssw plugin run` exits successfully.
- **`sources.changed`** `{type, keys, account?}`. Capability
  `changeNotifications`. Watched sources of one of the plugin's types probably
  changed, such as after a webhook, a push channel or a local file change; at
  most 100 keys. The daemon reads each active, healthy group with that key
  (and account, if given) now. It is rate-limited: one early read per key in
  30 seconds and at most 120 keys per type and minute; more are dropped,
  polling finds them. Unknown keys are ignored. Both limits are fixed defaults
  of the daemon, not settings.
- **`authorize.progress`** `{requestId, step}`. A step of a running
  [`authorize`](#authorize) request.
- **`log`** `{level: "debug" | "info" | "warn" | "error", message}`. Written to
  the plugin log. Never include credentials or source content.

## Errors

| Code | Meaning | Daemon behavior |
| --- | --- | --- |
| `-32602` | Invalid parameters, such as an unsupported URL | Enrollment is refused with the message |
| `-32601` | Unknown method | |
| `-32010` | Sign-in required for the account | The account needs sign-in; see `account.state` |
| `-32011` | Source not found or no longer accessible | Failed read of kind `not-found` |
| `-32012` | Rate limited; `data.retryAfterS` when known | Every source with the budget key is deferred |
| `-32800` | Request cancelled, the reply to `cancel` | Treated as a timeout |
| Other | Failed request | Retried on the next cadence with backoff |

A thrown error from `read` is a `failed` read of every due unit. Prefer
returning a `ReadResult` with per-unit outcomes, so one failing unit does not
hide the others.

## Structured evidence

Structured watches deliver typed snapshots to code, not text to a model. A
source type that declares `evidence` in its manifest produces snapshots of
that [kind](evidence-kinds.md).

- **When to return it.** When `structured` is true, return a snapshot on
  every read that covers its fields, for `full`, `delta` and `partial` outcomes
  alike; mark fields the read did not verify as `unknown`. When the read failed,
  return a snapshot whose fields are `unavailable` with the reason. Omit
  `evidence` only when nothing it describes was read, such as an `unchanged`
  result: the daemon then keeps the previous revision. A missing snapshot is
  never turned into unavailable evidence for plugin sources. When
  `snapshotRequired` is set, the daemon has no previous revision for some
  watch: read what the snapshot needs and return it.
- **Validation.** The daemon validates the core fields against the kind
  schema and the extension against the plugin's extension schema. On mismatch
  it rejects only the read's evidence, with the schema path in the plugin log.
- **Delivery.** The daemon compares snapshots field by field, extension
  included, and creates a snapshot event when a value or a field's coverage
  changes. Item changes, such as new comments, travel as `item` events with the
  item's projection. See [IPC: structured packets](ipc-v1.md#structured-packets).

## Interactive commands

`ssw plugin run <name> <command> [args...]` starts the installed plugin with
`SSW_PLUGIN_MODE=interactive`, the user's terminal attached and `<command>`
and its arguments appended to the manifest command. No JSON-RPC is used. Use
it for sign-in, sign-out and diagnostics. Exit 0 on success; the CLI then
tells a running daemon to send `accounts.reload` and to retry the plugin's
reads that were waiting for sign-in.

The daemon-run instance and an interactive instance can run at the same time.
Every credential change (refresh, sign-in, sign-out, reload) should hold a
cross-process lock for the credential and check a stored credential
generation before writing, so the two never overwrite each other. The sample
plugin shows one way.

## Rules for plugin authors

The [adapter guide](adapter-guide.md)'s rules apply in full. The short
version:

1. **Missing a change is worse than a slow one; guessing a change is worse
   than missing one.** When in doubt, return `partial`.
2. **Code reads, the daemon compares, the model judges.** Never filter changes
   by importance or decide removal in the plugin.
3. **Bound everything.** Honor `deadline`, `callAllowance`, page budgets,
   retries and response sizes. An exhausted budget is `partial`, not an endless
   loop.
4. **Use read-only provider calls only.** If the credential allows writes,
   enforce an allowlist of read operations in code and fail closed on anything
   else.
5. **Credentials stay in the plugin.** Store them in the OS credential store
   under a namespaced entry, or in `SSW_PLUGIN_STATE_DIR` with owner-only
   permissions. Never log or return them; the daemon never sees them.
6. **Treat provider content as data.** Never execute or follow it.
7. **Bind every read to a verified identity.** Verify the account the provider
   reads as at sign-in, after credential changes and before any read whose last
   verification is older than a bound the plugin documents. A different account
   is an `auth` error, never a silent switch.

## Minimal plugin

A plugin that reads records from `records.json` in its state directory, with
one snapshot unit and no dependencies:

```json
{
  "protocol": 1, "name": "minimal", "version": "1.0.0", "command": ["node", "main.mjs"], "concurrency": 1,
  "sources": [{
    "type": "minimal-record", "hosts": ["minimal://records"], "urlPatterns": ["^minimal://records/[a-z0-9-]+$"],
    "units": [{ "name": "fields", "category": "fields", "model": "snapshot" }],
    "categories": ["state", "fields"], "defaults": { "cadenceS": 300, "minCadenceS": 60, "until": ["closed"] },
    "projectionVersion": 1, "urgency": { "state": "immediate" }
  }]
}
```

```js
// main.mjs
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const fail = (code, message) => Object.assign(new Error(message), { code });
const handlers = {
  initialize: () => ({ name: "minimal", version: "1.0.0", sources: ["minimal-record"] }),
  canonicalize: ({ url }) => {
    const id = /^minimal:\/\/records\/([a-z0-9-]+)$/.exec(url)?.[1];
    if (!id) throw fail(-32602, "Unsupported URL");
    return { key: `minimal-record:${id}`, locator: { id }, url: `minimal://records/${id}` };
  },
  resolveAccount: () => ({ account: "local", budgetKey: "local" }),
  read: async ({ locator }) => {
    let records;
    try {
      records = JSON.parse(await readFile(join(process.env.SSW_PLUGIN_STATE_DIR, "records.json"), "utf8"));
    } catch {
      return { units: { fields: { outcome: "failed", error: "records.json is unreadable" } }, cache: {} };
    }
    const record = records[locator.id];
    if (!record) throw fail(-32011, "Record not found");
    const items = [
      { key: "state", category: "state", projection: { state: record.state }, transitionFields: ["state"],
        summary: { what: "state", detail: record.state } },
      { key: "title", category: "fields", projection: { title: record.title }, summary: { what: "title", detail: record.title } },
    ];
    return { units: { fields: { outcome: "full", items } }, cache: {}, ...(record.state === "closed" ? { terminal: "closed" } : {}) };
  },
  shutdown: () => {
    setImmediate(() => process.exit(0));
    return {};
  },
};

const pending = new Set();
createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === undefined) return; // cancel and accounts.reload: nothing to do here
  const work = (async () => {
    try {
      const handler = handlers[message.method];
      if (!handler) throw fail(-32601, "Method not found");
      send({ id: message.id, result: await handler(message.params ?? {}) });
    } catch (error) {
      send({ id: message.id, error: { code: error.code ?? -32000, message: error.message } });
    }
  })();
  pending.add(work);
  work.finally(() => pending.delete(work));
}).on("close", async () => {
  await Promise.allSettled([...pending]);
  process.exit(0);
});
```

Edit `records.json` in the state directory to produce a change. The
[sample plugin](../examples/plugin-sample/) adds cancellation, cache
shortcuts, cursor-based `delta` reads, `partial` results under a call budget,
typed evidence with an extension, sign-in with a credential lock and
interactive commands.

## Building a plugin

1. Read this reference, the adapter guide, the sample plugin and the schemas
   in `schemas/plugin/v1/`. Generate types from the schemas if your language
   supports it.
2. Map the provider: for each resource, list the read calls, how errors,
   truncation and paging appear, and which fields are volatile.
3. Write `plugin.json`: types, hosts, URL patterns, units, categories, defaults
   and urgency.
4. Implement `canonicalize` and `resolveAccount` first, then `read` for one
   unit with `full` outcomes only.
5. Add `partial` handling for every truncation, page-budget and count-mismatch
   case, then `delta` units and `cache` shortcuts.
6. Add credentials and an interactive sign-in command if the provider needs
   one.
7. Test with recorded provider responses, including errors, truncation, empty
   and malformed pages, and identity changes. Never record real credentials or
   private content.
8. Run `ssw plugin check <dir> --url <test resource>` until it passes. Then
   install the plugin in an isolated `SSW_STATE_DIR` and watch a test resource
   before installing it for real.

## Versioning

Additive optional fields keep the protocol version. Anything else, such as a
new required field, a changed meaning or a removed method, increases it. A
watcher release that introduces a protocol version keeps supporting the
previous one for at least one release cycle and publishes both schema sets.
Evidence kinds version independently; see
[Evidence kinds](evidence-kinds.md#versioning).
