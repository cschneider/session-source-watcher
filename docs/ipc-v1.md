# Local IPC reference (protocol 1)

This reference describes the implemented contract. Parameter validation and
routing live in [`methods.ts`](../src/protocol/methods.ts) and
[`server.ts`](../src/daemon/server.ts).

## Transport and authentication

The daemon listens on a local socket (`daemon.sock`, or a named pipe on
Windows). Use [`resolvePaths`](../src/protocol/paths.ts) to locate the socket
and `client.secret`; both honor `SSW_STATE_DIR`. The protocol uses UTF-8
newline-delimited JSON-RPC 2.0. Both peers can send requests; replies use the
request ID and have either a `result` or an `error`. Use numeric request IDs
and keep each frame below 1 MiB.

The daemon sends the `challenge` notification with `{nonce}`. Within ten
seconds, send `hello` with `{protocol: 1, role, client, proof}`. `role` is
`adapter`, `cli` or `ui`; `client` identifies the software. `proof` is the
lowercase hexadecimal HMAC-SHA256 of `nonce|1|role|client`, keyed with the raw
bytes of `client.secret`. A successful hello returns
`{protocol, connectionId, release}` (`release` may be absent on older daemons).
A wrong protocol or proof closes the connection. The secret grants local
authority, including the ability to identify as CLI or UI; do not share
it with untrusted clients.

An adapter binds by `(harness, hostId, nativeSessionId)`. Reuse those
identifiers across reconnects; the binding ID is durable, the connection ID
is not. A second adapter binding the same tuple replaces its delivery link and
increments the delivery epoch. Do not bind the same session twice to obtain a
second stream. The current adapter is required for enrollment, lifecycle,
structured delivery receipts and packet progress. Progress from a previous epoch is not applied.

## Methods

Parameters are objects. `scope` means an optional `session`: CLI/UI clients
use a binding ID, native session ID or unique prefix of at least eight
characters (omission works only with one non-ended binding). An adapter can
omit `session` or name only its own exact binding or native session ID.
`ref` means `{...scope, watch, expectedRevision?}`. Use the watch ID returned
by the daemon; abbreviated IDs must resolve uniquely in that binding.

| Method | Caller | Parameters | Result |
| --- | --- | --- | --- |
| `hello` | Any before authentication | See handshake | Protocol, connection ID, release |
| `session.bind` | Adapter | `{harness, hostId, nativeSessionId, label?, tier, capabilities?}`; tier is `message`, `next-turn` or `pull` | `{bindingId, epoch, capabilities?}` |
| `session.lifecycle` | Bound adapter | `{state, at?}`: `at` is when the adapter observed the transition (epoch ms); a `busy` sent late, such as after a reconnect, gives its turn's actual start, which decides whether a completion outcome belongs to that turn. `state`: `connected`, `busy`, `idle`, `disconnected`, `archived`, `done` or `resumed`. `archived` suspends the session's active watches; `archived` and `done` start one shared expiry clock (`archivedWatchExpiryDays`) after which the session's live watches expire. A done session keeps watching: only comments, reviews and state changes by another person who is not automation keep their urgency and are delivered; its own, automated and routine changes, and the change that finishes a source, become `low` and wait for its next turn. `resumed` reactivates suspended watches; paused watches stay paused. An adapter reports `done` only from a host signal. The daemon also marks a session done itself when its Session Completion State record gets an outcome, and resumes it when that outcome is cleared. An adapter's `resumed` reconciles archiving only: it leaves a done session done, so a reconnect does not reactivate its watches; a new turn (`busy`) does | `{ok: true}` |
| `sessions.list` | CLI/UI | None | Array of `{id, harness, session, label, status, lastSeen, watches}` |
| `daemon.info` | Authenticated | None | `DaemonInfo` in `methods.ts`: `{release, protocol, pid, node, startedAt, uptimeS, clients, settings, supervisor}`; `settings` are the effective values of `settings.json` after defaults; `supervisor` `{kind, restart, restartsAfterStop, startedBy?, service?}` says how the daemon was started, and `service` `{manager, installed, path, restartsAfterExit}` describes this platform's login service file (see [Stopping and restarting](#stopping-and-restarting)) |
| `daemon.stop`, `daemon.restart` | CLI/UI | `{drainMs?}`: 0 to 60000, default 10000 | `DaemonShutdown` in `methods.ts`: `{action, started, pid, drainMs, supervisor}`, sent before the daemon drains; `started: false` with the `action` in progress when one was already requested. `daemon.stop` is refused (`-32004`) when `supervisor.restartsAfterStop`: "The watcher daemon runs as a login service, which macOS restarts. To end it for good: ssw service uninstall" |
| `status` | Authenticated | None | `{release, sessions, watches, liveWatches, watchingSessions, expiredWatches, collectors, overdueCollectors, budgets, callBudgets, plugins, connectionProblems, openPackets, clients}`; `watches` counts active watches, `liveWatches` active, paused and suspended ones, `watchingSessions` the sessions that have a live watch; `connectionProblems` lists the current [sign-in problems](#sign-in-problems) as `{id, label, state, message, since, fix}`; a polled collector has `overdue: true` when `nextRun` is older than max(cadence, 60 s) and no read lease is live; a collector with no active watch has `state: "idle"` and `nextRun: null`, since only groups with an active watch are polled. `expiredWatches` counts expired watches by `endReason` |
| `source.read` | CLI/UI | `{source}` | `SourceEvidence` (see below) |
| `source.observe` | CLI/UI | `{type, key}` | `{ok: true}` |
| `source.unobserve` | CLI/UI | `{type, key}` | `{removed: boolean}` |
| `source.evidence` | Daemon to observing CLI/UI | `SourceEvidence` | Notification; no reply |
| `watch.add` | Bound adapter or CLI/UI | `{...scope, source, changes?, policy?, reason?, baseline?, delivery?}` | Watch view plus `created` |
| `watch.update` | Bound adapter or CLI/UI | `{...ref, changes?, policy?, reason?}` | Updated watch view |
| `watch.pause`, `watch.resume` | Bound adapter or CLI/UI | `ref`; CLI/UI can also resume a suspended watch | Watch view |
| `watch.wake` | CLI/UI | `ref`; restarts the polling window for an active watch whose source supports active polling; permits a throttled retry of GitHub sign-in failures and refused resources with current credentials | Watch view |
| `watch.remove` | Bound adapter or CLI/UI | `ref` | `{removed}` |
| `watch.restore` | Original remover | `ref`; undo a recent removal | Watch view |
| `watch.prune` | Bound adapter or CLI/UI | `{dryRun?, session?, source?, olderThan?, watches?}`; `dryRun` defaults to `true`. `watches` (labels from a preview) limits an applied prune to those candidates, so a watch that became eligible after the preview stays. A bound adapter acts only on its own session's watches with origin `agent`, the same authority as `watch.remove`, and cannot pass `source`; other sessions, `source` and user-added watches are CLI/UI only. `source` is a source key or URL, or a watch ID; `olderThan` a duration such as `12h` or `7d`, measured from the archive, done mark or disconnect, or for finished watches from their end | `PruneResult` in `methods.ts`: `{dryRun, candidates, removed}`; candidates grouped by `session-archived`, `session-done`, `session-gone` and `finished`. Applied removals are undoable with `watch.restore` like `watch.remove` |
| `watch.refresh` | Bound adapter or CLI/UI | `scope`; brings eligible collectors forward, throttled per binding and authority (10 s). CLI/UI can retry GitHub auth failures, reactivates the session's suspended watches (paused ones stay paused) and wakes sleeping watches of actively polled sources; adapters preserve auth backoff and suspension. Rate-limit backoff is always preserved | `{refreshed, resumed, suspended}`; `refreshed` is the number scheduled, not a read result, `resumed` the suspended watches reactivated and `suspended` those still suspended |
| `watch.list` | Bound adapter or CLI/UI | `scope` | `{watches, removed}`; see `WatchView` in `methods.ts`. A stopped watch carries `endReason` (`session-archived`, `session-done`, `session-gone`, `expires-at`, `source-finished`, `removed`, `pruned:<reason>`, `replaced`). `removed` lists only removals still within the one-minute undo window, at most 20 |
| `watch.pending` | Bound adapter or CLI/UI | `scope` | `{events, packets, history}`; see `PendingView` in `methods.ts` |
| `watch.ack` | Bound structured adapter | `{packet, events, outcome: "handled"}`; all packet event IDs required | `{assessed, packetClosed}` (legacy wire field names) |
| `packet.progress` | Bound adapter | `{packet, epoch, status, receipt?, reason?}` | `{ok: true}`; stale epochs and closed packets may be ignored |
| `packet.deliver` | Daemon to adapter | `{packet, epoch, title, text, urgency}` | `{status, receipt?, reason?}` |
| `packet.reconcile` | Daemon to adapter | `{packet, epoch, sentAt?}`; send time is epoch milliseconds | `{status, receipt?, reason?}` |
| `sources.list` | Bound adapter or CLI/UI | None | `SourceView[]` in `methods.ts`: `{id, kind, label, version, state, enabled, types, disabledReason?, error?, signIn?, connections}`. Plugins built into the daemon come first, such as GitHub (`github`, `kind: "builtin"`, `version: null`, `state` `running` or `disabled`); each installed plugin follows with its process state. `connections` counts its `connections.list` entries |
| `sources.enable`, `sources.disable` | CLI/UI | `{id}`: `github` or a plugin name (`plugin:github` for a plugin named github) | The updated `SourceView`. Persists. Disabling GitHub stops polling and notification hints for its collectors, which keep their state, and refuses `watch.add` and `source.read` of GitHub sources with an error naming `ssw sources enable github`; enabling brings its reads forward. A plugin is disabled or enabled as with `ssw plugin disable`/`enable` |
| `sources.accountsReload` | CLI/UI | `{id}`; after an interactive sign-in | `{notified, accounts}`. The plugin (GitHub included) reloads its credentials; reads waiting for sign-in, and reads whose last attempt failed with an auth error, are retried |
| `connections.list` | Bound adapter or CLI/UI | None | `ConnectionView[]` in `methods.ts`, one per source and account (see below) |
| `connections.observe` | Bound adapter or CLI/UI | None | `{ok: true}`; the connection receives `connection.changed` notifications until `connections.unobserve` or disconnect |
| `connections.unobserve` | Bound adapter or CLI/UI | None | `{removed}` |
| `connections.authorize` | CLI/UI | `{id}`: a `connections.list` ID (case-insensitive) | `{id, authorization}`; starts the source's sign-in for that connection, whose steps follow as `connection.authorize.progress` (see [Signing a connection in](#signing-a-connection-in)). `-32003` for an unknown connection, `-32004` when the source is disabled, cannot sign in here (the error names the command to run) or a sign-in of the connection is already running |
| `connections.authorize.cancel` | CLI/UI | `{id}` | `{cancelled}`; the running sign-in ends with a `failed` step `Cancelled` |
| `connection.authorize.progress` | Daemon to the client that called `connections.authorize` | `ConnectionAuthorizeProgress` in `methods.ts`: `{id, authorization, step}` | Notification; no reply |
| `connection.changed` | Daemon to observing client | `ConnectionChange` in `methods.ts` | Notification; no reply (see [Sign-in problems](#sign-in-problems)) |
| `plugins.sync` | CLI/UI | None | `PluginSyncResult` in `methods.ts`: `{list, outcomes, reloaded}`. Installs or upgrades the plugins in the `pluginList` setting, as `ssw plugin sync` does, and reloads the plugins when one was installed or upgraded; `outcomes` has one `{repo, result, name?, version?, previous?, error?}` per listed plugin, `result` being `installed`, `upgraded`, `current` or `failed`. Bound session adapters are refused (`-32001`); `-32004` without a `pluginList` or while a sync runs. Can take minutes |
| `plugins.list` | CLI/UI | None | Deprecated alias for this protocol version; use `sources.list`. Installed plugins: `{name, version, enabled, state, generation, pid?, types, disabledReason?, error?, signIn?, accounts}` |
| `plugins.reload` | CLI/UI | None | Deprecated for this protocol version. Re-reads installed plugins (install, enable, disable, remove, upgrade); `{plugins}` |
| `plugins.accountsReload` | CLI/UI | `{name}` | Deprecated alias of `sources.accountsReload` for this protocol version |

`source` is a URL string or `{type?, url}`. Plugins built into the daemon
(GitHub) are tried first, for any URL;
a URL that matches an installed plugin's patterns is canonicalized by the
plugin, which may take up to 30 seconds. `changes` is an array of
source-specific categories. `policy` accepts `{cadenceS?, until?, urgency?,
expiresAt?}`; `until` lists terminal states and `urgency` maps categories to
`immediate`, `batched`, `low` or `passive`. Timestamps accepted in requests
are integer epoch milliseconds or ISO datetimes with an offset.
`baseline: "current"` (default) treats existing content as seen;
`"assess"` can enqueue selected existing content.

A watch whose plugin account needs sign-in has `signIn: {plugin, account,
hint, message?}` in its view, and its `coverage` names the command to run.
Such a watch records no observations until the account is ready. `status`
lists `plugins` with each plugin's process state and account states, and
`callBudgets` with the calls used and reserved per budget key in the current
hour.

A connection is one source read with one account. Every source, GitHub
included, is a plugin, and its connections are built the same way. A
connection's `id` is `<source>:<key>`: the key is the part after `<source>:` of
the budget key the plugin returns from `resolveAccount` when that part
qualifies the account as `<server>/<account>` (GitHub returns `github:<host>/<login>`, so the same login on
two servers stays two connections, `github:<host>/<login>`), and otherwise the
account. Every account with a live (active, paused or suspended) watch is
listed, and so are accounts without watches that the plugin reports through
`account.state` or `accounts.describe`, so a user can sign in ahead of time.
A described account is matched to its connection by its `budgetKey` (see the
[plugin API](plugin-api.md#accountsdescribe)) and sets `label`, `server`,
`covers`, `signIn: {authorize, command?, help?}` and the credential state.
GitHub describes the accounts mapped in `github-accounts.json` (`ssw
accounts`, mapped scopes in `covers`), the accounts the GitHub CLI is signed in
with (its `hosts.yml`), and accounts it read with, each after a local token
check (`gh auth token --hostname <host> --user <login>`, no network, 5 s
timeout, cached for 60 s; the token is discarded and never logged or
returned): without a token, or with the token GitHub last rejected, the state
is `signin_required` with the `gh auth login` command; otherwise `ready`.
`auth.state` is `ready`, `signin_required`, `denied`, `unknown` or `none`
(source disabled). A sign-in gap the plugin reports, or an auth error of a read,
gives `signin_required`; resource denials give `denied` only under the rule in
[GitHub access errors](#github-access-errors), with the provider's explanation
as the fix; otherwise a completed read gives `ready`. `auth.lastOkAt` is the
latest complete read. `budget` is the provider's last rate-limit snapshot for
the connection's budget key (as a read reports it), or else the calls the
account used and reserved this hour against its budget keys, with the
manifest's `callsPerHour` as `limit`; `null` before any read. Rate limits and
rate-limit backoff are kept per budget key; GitHub's is per server and login,
shared by all GitHub source types. `counts.byType` counts collectors with a live watch by
source type: `active`, `sleeping` (active polling window over), `idle` (no
active watch), `done` and `disabled` (source disabled) partition them, and
`blocked`, `degraded` and `overdue` (as in `status`) count polled collectors
with that condition. `watches` counts live watches.

### GitHub access errors

GitHub's `401` and a failing local credential (`gh auth token`) are `auth`
errors: the login itself is unusable, the collector waits a day or for a
sign-in, and the connection needs sign-in. A `403` refuses one resource, not
the login: it is a `denied` error of that collector, which backs off like a
failing read (at most 30 minutes) so access that returns is noticed. Its
message carries GitHub's reason: the single sign-on authorization URL from
`X-GitHub-SSO`, an organization IP allow list (connect to a permitted
network), or GitHub's own message. A `403` with `x-ratelimit-remaining: 0`, a
`Retry-After` or a secondary rate limit message is a rate limit. The watch view
then carries `problem: {kind: "denied", message}` and `health: "blocked"`;
other watches of the connection keep reading. The connection itself is
`denied` only when every polled watch of the account is denied and there are
at least two; its fix names the cause (permitted network, single sign-on
authorization, or access for the account) instead of `gh auth login`.

### Sign-in problems

A connection has a sign-in problem while its `auth.state` is
`signin_required` or `denied`. Its view then carries `problem: {state,
message, since, fix}`: when the problem started and the command that fixes it
(GitHub: `gh auth login --hostname <host>`, or for `denied` the step that
[restores access](#github-access-errors); plugins: the `signIn` command of
`accounts.describe` or the manifest). The daemon re-evaluates connections
every 30 seconds from its store, and every 5 minutes also with the local
GitHub token check and plugins' `accounts.describe`; every `connections.list`
call re-evaluates too.

Each transition is signalled once per connection, never per collector or
read, and the state survives restarts:

- **problem**: the connection starts needing sign-in or is denied access.
- **reminder**: the problem is still there 24 hours after the last signal.
- **recovered**: the connection is `ready` again. A connection that
  disappears or whose source is disabled ends its problem without a signal.

Every session with live watches read through the connection gets one chat
message per transition, carried by one of its active chat watches (category
`connection`): "`<connection> needs sign-in · N watches paused`" with the fix
(`batched` urgency), or "`<connection> signed in again`" (`low`). A message
still undelivered when the next transition comes is superseded by it. Clients
that called `connections.observe` receive the same transition as
`connection.changed` `{kind, id, source, label, state, message, fix, since,
watches}`, for a badge or toast; like `source.evidence` the stream is
connection-local and live-only, so call `connections.list` after
(re)connecting. `ssw doctor` reports each problem with its fix as a failed
check, and `ssw connections` prints the fix.

### Signing a connection in

`connections.authorize {id}` signs a connection in through its source's
[`authorize`](plugin-api.md#authorize), for user interfaces that offer a
sign-in button per connection. Only CLI and UI clients may call it; bound
session adapters are refused, as agents never sign accounts in. One sign-in
runs per connection at a time. The reply `{id, authorization}` comes first;
then each step for the user arrives as `connection.authorize.progress`
`{id, authorization, step}`, where `step` is one of:

| `kind` | Fields | The client |
| --- | --- | --- |
| `device_code` | `verificationUri, userCode, expiresAt` | Shows the URI and code |
| `browser` | `url` | Opens or shows the URL |
| `command` | `argv, label?` | Shows the command for the user to run in a terminal |
| `waiting` | `message` | Shows that the source waits for the user |
| `done` | | Signed in; ends the sign-in |
| `failed` | `message` | Ends the sign-in; `Cancelled` after `connections.authorize.cancel`, a disconnect of the requesting client or a daemon shutdown |

Steps go only to the requesting client: no other client, log, store or
chat message sees a device code or URL, and no step carries a token. The
daemon never runs a `command` step: sign-in commands are interactive, and the
plugin protocol has no marker for a command that is safe to run without a
terminal. GitHub's sign-in is such a step (`gh auth login --hostname
<host>`), followed by `waiting` until the GitHub CLI has a token. When the
source reports the account ready, the daemon reloads the source's accounts
(as `sources.accountsReload`), retries the connection's held reads at once
and re-evaluates connections, so observers receive `connection.changed`
`recovered`; only then is `done` sent. If the requesting client disconnects,
the sign-in is cancelled. `ssw connections authorize <id>` prints the steps
and waits for `done` or `failed`; Ctrl-C cancels.

While a source is disabled (GitHub, or a plugin disabled by the user or
after repeated failures), its collectors are not read, `status` reports them
with `state: "disabled"`, `nextRun: null` and never as overdue, `ssw doctor`
does not warn about them, and their watch views have no `nextCheck` or
`polling` and a `coverage` starting with `source disabled:`.

Send `expectedRevision` from the last read on mutations. If supplied and
stale, the daemon returns `-32002` with the current watch view in `error.data`.
Other notable errors are `-32601` (unknown method), `-32602` (invalid
parameters), `-32001` (authority), `-32003` (missing or ambiguous reference)
and `-32004` (refused). Agent watches default to seven days, capped at
thirty days, with at most twenty active, paused or suspended agent watches. An explicit expiry
must be in the future. Completed and expired watches remain visible; a
terminal source can finish collection while its final packet is still pending.
A live duplicate returns the existing watch rather than updating it. Removal
leaves a tombstone: an agent cannot silently recreate a user-removed watch.
Within 60 seconds, the actor that removed a watch can restore it, provided
no replacement exists.

## Stopping and restarting

`daemon.stop` and `daemon.restart` are a planned stop, for user interfaces
and `ssw stop`/`ssw restart` (which confirm unless `--yes`); bound session
adapters are refused. After the reply, the daemon takes no new collector
leases and starts no new deliveries, waits up to `drainMs` for reads and
sends in progress to commit their results, then closes its clients and
plugins, which cancels what is still running: such a read keeps its lease
until the next daemon starts, and such a packet is reconciled as after any
restart. It then releases its socket and lock and exits. Requests are still
answered while it drains. Watches, pending updates and delivery state are
kept in the store.

What restarts the daemon depends on how it was started, reported as
`daemon.info` `supervisor.kind`:

| `kind` | Started by | `daemon.restart` | `daemon.stop` |
| --- | --- | --- | --- |
| `launchd` | The macOS login service from `ssw service install` (`KeepAlive`) | Exits; launchd starts the next daemon | Refused, since launchd would start it again (`restartsAfterStop`); `ssw service uninstall` ends it for good |
| `systemd` | The Linux user service from `ssw service install` (`Restart=on-failure`) | Exits with 75; systemd starts the next daemon | Exits with 0; it stays stopped until the service is started. Refused when the unit has `Restart=always` |
| `detached` | An adapter or the CLI on demand (Copilot, OpenCode and OpenChamber), or `ssw daemon --detach`; `startedBy` is `client`, `detach` or `restart` | Starts the next daemon detached, with the same command, once its lock and socket are released | Exits; a connected adapter starts a daemon again when it reconnects |
| `foreground` | `ssw daemon` in a terminal | As `detached`: the next daemon runs detached, not in the terminal | Exits |

OpenChamber has no daemon supervisor of its own: its OpenCode plugin starts
the daemon on demand, so the daemon is `detached`, and the plugin reconnects
after a stop or restart. The kind is detected from the process environment:
`SSW_DAEMON_STARTED_BY` set by the starter, launchd's `XPC_SERVICE_NAME`
equal to the service label, or systemd's `INVOCATION_ID` for the daemon's own
process.

## Read-only source evidence

`source.read` (also `ssw read <url> --json`) uses the same source canonicalizer
and account resolution as enrollment. It asks an evidence-capable source for
a fresh snapshot with an empty baseline and all its declared units and
categories. It never returns a watch's cached snapshot. It does not need a
session binding, write a collection checkpoint, change a watch, or deliver
anything to a session or observer.

The response `SourceEvidence` has shape `{source: {type, key, url}, snapshot,
error?}`. `snapshot` is a [typed evidence snapshot](evidence-kinds.md),
including the provider extension and its coverage when present, or a legacy
[pull request snapshot](../src/core/evidence.ts). `snapshot: null` means no
usable evidence was returned; it cannot establish that a field is absent.
`error`, if present alongside a snapshot or null, is `{kind, message,
retryAfterS?}`. Read field coverage even when a read returns a snapshot: the
provider may return partial evidence. Unsupported URLs, source types without
typed evidence, resolution failures and concurrency refusals are RPC errors.

Allow 185 seconds on the client: canonicalization and account resolution can
each take up to 30 seconds, and the provider's read deadline can be up to 120
seconds. The read shares existing provider call budgets, rate-limit backoff
and account concurrency limits. It does not override a matching watch's auth
backoff; plugin accounts also keep their normal sign-in state. No watch is
needed to make a one-time read of a source with a paused or removed watch.

To passively receive evidence from existing watches, install a notification
handler on the connection, then call `source.observe` with the exact `{type,
key}` from a successful `source.read` or the `source` of a watch view.
Registration is idempotent and limited to 200 identities per connection.
`source.evidence` carries the `SourceEvidence` from a watch read after its
transaction commits, provided at least one watch that started the read was
still active at commit. It forwards snapshots the provider already returns,
including unchanged snapshots if the provider returns them. Providers that
omit snapshots on chat reads will produce no notifications for those reads.
Registration does not request additional reads or change provider inputs,
watch categories, delivery, cadence or terminal policy.

This stream is connection-local and live-only; there is no replay or initial
snapshot. It can include reads using any account watching the exact source
identity, so only trusted same-user clients should register. `source.unobserve`
or disconnecting drops the registration. Slow readers can be disconnected;
on reconnect, re-register and use `source.read` when a fresh snapshot is
needed. Treat all provider evidence as untrusted data.

## Delivery

The daemon pushes chat packets to connected `message` adapters. `next-turn` and
`pull` do not implement automatic chat delivery. Structured delivery depends
on the negotiated receiver capability, independently of the tier. A chat packet carries
bounded untrusted text with the included event IDs. A binding has one open
packet per delivery mode; more events can queue behind it.

Delivery status is `admitted`, `not-admitted`, `unknown`, `consumed` or
`completed` (legacy). `admitted` is provisional when the host only queues in
memory. Report `consumed` when delivery to the intended session is confirmed,
which closes the chat packet without waiting for the model. A legacy
`completed` report also proves chat delivery. Report `not-admitted` only with evidence the harness did
not accept the packet; the daemon can then retry. Report `unknown` when
acceptance cannot be established; the daemon reconciles rather than blindly
resending. Upon reconnect the daemon can reconcile packets from older
epochs. Packet and event IDs, not receipts or epochs, identify the work.

A chat adapter can also report `cancelled` when the host confirms the user
cancelled an inbox item. The daemon closes the packet as an undeliverable gap and
does not retry it. Structured adapters cannot cancel delivery this way.

`watch.pending` is a diagnostic view of outstanding delivery and gaps, not
an inbox or a task list. Its result is capped (200 events, 20 packets and
200 superseded status history entries).

### Structured packets

Structured delivery has two packet versions. Version 1 carries GitHub pull
request snapshots in their own form. Version 2 carries snapshots of public
[evidence kinds](evidence-kinds.md) (`issue`, `change`, `thread`) and item
events, for built-in and plugin sources alike.

| Capability | Watches it can enroll | Packets |
| --- | --- | --- |
| `{structuredPackets: 1}` | GitHub pull requests | `schemaVersion: 1`, unchanged |
| `{structuredPackets: 2, accepts: {issue: [1], change: [1]}}` | Any source type whose evidence kind and version are accepted | `schemaVersion: 2`; pull requests as `change` v1 |

`session.bind` echoes the negotiated capability; for version 2 it returns the
accepted kinds and versions the daemon can produce, such as
`{structuredPackets: 2, accepts: {issue: [1]}}`. Version 2 without `accepts`
is refused. A structured `watch.add` is refused when the binding does not
accept the source's kind and version. If a binding reconnects with a
capability that cannot take a watch's pending events, they wait and
`watch.list` reports `deliveryGap`.

A version 2 packet is
`{schemaVersion: 2, packet, epoch, delivery: "structured", events, evidence}`
with one event. Snapshot events have `kind` `initial`, `snapshot`,
`coverage-gap` or `terminal` and an `evidenceRevision` naming their entry in
`evidence`: `{revision, snapshot, lastCompleteAt}`, where `lastCompleteAt`
gives the last complete read time per core field. A snapshot event is created
when a value or a field's coverage changes, never because only the read time
advanced. A new structured watch is read right away, also when it joins a
source that is already read, so its first snapshot does not wait for the
cadence. `initial` is the first snapshot whose fields are all complete or
`unsupported`; `terminal` reports a new non-open `state`.

Item events have `kind: "item"` and an `item`:
`{op: "added" | "changed" | "removed", key, unit, category, version?,
itemRevision, actor?, occurredAt?, summary, projection}`. They follow the
watch's `changes` categories; the initial baseline produces a snapshot, not
item events. Their payload is stored when the observation is committed, so a
later read cannot change an undelivered event. Projections larger than 64 KiB
are delivered empty with `projectionTruncated: true`. Treat item content as
untrusted data.

#### Version 1: pull request snapshots

An adapter with a registered receiver advertises
`capabilities: {structuredPackets: 1}` in `session.bind`. Check that the
daemon echoed that capability before sending `delivery: "structured"` in
`watch.add`: older daemons ignore the new fields. Only the owning adapter can
enroll a structured GitHub PR snapshot watch: sources whose evidence is
`change` v1 (GitHub pull requests), which version 1 packets carry in the
pull request snapshot form below. Omitted delivery selects chat.
Mode is immutable, and an existing watch for the source cannot be enrolled in
both modes. A reconnect without the capability leaves work pending and
`watch.list` reports `deliveryGap`; evidence is never sent as chat.
Adding an expired structured watch in the same mode starts a fresh baseline.
Undoing the removal of an active structured watch schedules a fresh snapshot
so evidence invalidated with the old generation cannot be lost.

The same `packet.deliver` method sends
`{schemaVersion: 1, packet, epoch, delivery: "structured", events, evidence}`.
Events identify the watch generation, source, observation time, kind and
evidence revision (see the [packet types](../src/protocol/methods.ts)). Each
evidence entry has the [typed snapshot](../src/core/evidence.ts) and last
complete read times, separate from current field coverage. A provider `null`
is not an unknown field. GraphQL review decisions must match the REST head;
REST mergeability can be unavailable or still computing. Unverified baseline
coverage is visible until the initial complete snapshot. Unchanged values
and coverage do not emit a snapshot just because the read time advanced.

`packet.reconcile` carries the same `schemaVersion` and `delivery`
discriminators, plus the same packet ID and current epoch. Retries reuse
the evidence and event IDs. Report `admitted` after the receiver accepts
the packet, and return a receipt covering all event IDs only after the
packet has been durably handed off. Only the current owning adapter can
confirm structured delivery. A
receiver should preserve admission evidence across reconnects; if uncertain,
report `unknown`, not `not-admitted`. Structured and chat delivery progress
independently. There is no model-facing acknowledgment tool.

### Copilot local receiver

The existing Copilot adapter publishes a mode-0600 `session-source-watcher/receiver.json`
under the SDK's session `workspacePath`. If the SDK does not provide a workspace
path, the adapter is chat-only. An explicitly configured same-user integration
reads `{schemaVersion, port, token}` and connects to `127.0.0.1:<port>` using the
same newline JSON-RPC framing. Treat the descriptor as a session-local credential:
do not include it in prompts, logs or repo files. It grants no daemon, tool or
user authority. A stale descriptor must be reread when the adapter restarts.

The integration calls `receiver.register` with `{schemaVersion: 1, token}` and
keeps that connection open. Only one receiver can register, and registration
does not add watches. The existing Copilot `watch_add` tool can enroll an explicit
structured watch after the adapter negotiates capability on its existing binding.
The host can briefly report the receiver unavailable while the binding reconnects.

A receiver for kind-based packets registers with
`{schemaVersion: 2, token, accepts: {<kind>: [<versions>]}}`; the adapter then
negotiates `structuredPackets: 2` with those kinds, and the registration
answers `{schemaVersion: 2}`.

The receiver handles `packet.deliver` and `packet.reconcile` on the same connection.
Reply `{status: "admitted"}` for provisional acceptance and
`{status: "admitted", processed: [<exact packet event IDs>]}` after durable
handoff to the recipient. `processed` is a wire field name, not a requirement
to assess or act on the events. Use stable IDs to deduplicate; load durable receipts by packet ID
when reconciling. If a durable lookup proves the packet was never admitted,
reply `"not-admitted"` in `status`; if the outcome is uncertain, reply `"unknown"`.
The adapter forwards the delivery receipt as an exact `watch.ack`; it does not
give the receiver a daemon credential. Closing the connection withdraws the
binding capability and keeps pending work without a chat fallback.

### Copilot authenticated read bridge

`dist/adapters/copilot/read-bridge.js` is an opt-in library produced by building
the source checkout. The Copilot extension bundle does not export the library.
It is not a daemon endpoint or connector subscription. A host supplies a schema-bearing
`listTools` capability and permission-checked `callTool`, reviewed
read-only profiles, and a verified authenticated account/access scope with an
increasing connection epoch. Call `disconnect` when the capability or verified
authorization ends; never represent a stopped session as a supervised transport.
Requests name logical reads rather than providers, URLs, executables or native
tools. The bridge checks exact input schema and logical profile version, parses
arguments, bounds page count and total result size, and verifies identity on each
page. Parity in schema alone does not establish that a tool is read-only: the
owner must vet and configure the transport and profile together.

On Copilot hosts where session MCP discovery omits input schemas, initialize and
validate the session tool set, then read `input_schema` from the current tool
metadata matched by MCP server and tool name. Invoke through the session MCP
API. If the host cannot attest the schema, report a mismatch rather than
substituting the profile's expected schema.

Every call uses one shared deadline across schema discovery and pages. It does
not retry native calls automatically. A timed-out call holds its native slot until
the host settles it; a superseded epoch cannot return complete data. A gap
returns no partial pages and cannot certify a complete checkpoint. The bridge
does not install a connector or extract credentials. No profiles are enabled by
default, and the GitHub PR source continues to use its scoped direct API reads.

## Executable example

From a built checkout, use a short dedicated `SSW_STATE_DIR` and a test pull
request you control. The example creates an independent sample binding;
never supply the identity of a running adapter. Run `npm run build`, then:

```sh
export SSW_STATE_DIR="$(mktemp -d /tmp/ssw-example.XXXXXX)"
node docs/examples/ipc-watch.mjs https://github.com/example/project/pull/42
```

In another terminal or in GitHub, make a new PR change after the baseline.
The example displays the packet and confirms receipt automatically. It uses
an in-memory receipt set for this disposable binding. Stop it with Ctrl+C.
