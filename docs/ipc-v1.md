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
assessment and packet progress. Progress from a previous epoch is not applied.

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
| `session.lifecycle` | Bound adapter | `{state}`: `connected`, `busy`, `idle`, `disconnected`, `archived` or `resumed` | `{ok: true}` |
| `sessions.list` | CLI/UI | None | Array of `{id, harness, session, label, status, lastSeen, watches}` |
| `status` | Authenticated | None | `{sessions, watches, collectors, budgets, openPackets, clients}` |
| `watch.add` | Bound adapter or CLI/UI | `{...scope, source, changes?, policy?, reason?, baseline?, delivery?}` | Watch view plus `created` |
| `watch.update` | Bound adapter or CLI/UI | `{...ref, changes?, policy?, reason?}` | Updated watch view |
| `watch.pause`, `watch.resume` | Bound adapter or CLI/UI | `ref` | Watch view |
| `watch.wake` | CLI/UI | `ref`; restarts the active polling window for an active GitHub watch | Watch view |
| `watch.remove` | Bound adapter or CLI/UI | `ref` | `{removed}` |
| `watch.restore` | Original remover | `ref`; undo a recent removal | Watch view |
| `watch.refresh` | Bound adapter or CLI/UI | `scope`; brings eligible collectors forward, throttled per binding (10 s) and respecting auth/rate-limit backoff | `{refreshed}`; number scheduled, not a read result |
| `watch.list` | Bound adapter or CLI/UI | `scope` | `{watches, removed}`; see `WatchView` in `methods.ts`; at most 20 tombstones shown |
| `watch.pending` | Bound adapter or CLI/UI | `scope` | `{events, packets, history}`; see `PendingView` in `methods.ts` |
| `watch.ack` | Bound adapter | `{packet?, events?, outcome, deferUntil?, note?, chatOnly?}`; packet or nonempty IDs required | `{assessed, packetClosed}` |
| `escalation.resolve` | CLI/UI | `{...scope, event, note?}` | `{resolved}` |
| `packet.progress` | Bound adapter | `{packet, epoch, status, receipt?, reason?}` | `{ok: true}`; stale epochs and closed packets may be ignored |
| `packet.deliver` | Daemon to adapter | `{packet, epoch, title, text, urgency}` | `{status, receipt?, reason?}` |
| `packet.reconcile` | Daemon to adapter | `{packet, epoch, sentAt?}`; send time is epoch milliseconds | `{status, receipt?, reason?}` |

`source` is a URL string or `{type?, url}`. `changes` is an array of
source-specific categories. `policy` accepts `{cadenceS?, until?, urgency?,
expiresAt?}`; `until` lists terminal states and `urgency` maps categories to
`immediate`, `batched`, `low` or `passive`. Timestamps accepted in requests
are integer epoch milliseconds or ISO datetimes with an offset.
`baseline: "current"` (default) treats existing content as seen;
`"assess"` can enqueue selected existing content.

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

## Delivery and assessment

The daemon pushes chat packets to connected `message` adapters. `next-turn` and
`pull` do not implement automatic chat delivery. Structured delivery depends
on the negotiated receiver capability, independently of the tier. A chat packet carries
bounded untrusted text with the included event IDs. A binding has one open
packet per delivery mode; more events can queue behind it.

Delivery status is `admitted`, `not-admitted`, `unknown`, `consumed` or
`completed`. Admission says the harness accepted the packet, not that it
processed the events. Consumption says the harness began processing it.
Completion closes the packet and leaves any unassessed events visible as
unacknowledged. Report `not-admitted` only with evidence the harness did
not accept the packet; the daemon can then retry. Report `unknown` when
acceptance cannot be established; the daemon reconciles rather than blindly
resending. Upon reconnect the daemon can reconcile packets from older
epochs. Packet and event IDs, not receipts or epochs, identify the work.

After assessment, call `watch.ack` with the packet and exact event IDs;
omitting IDs assesses the eligible events in that packet, not later events.
`handled` and `dismissed` close the selected events. `escalated` leaves them
for user resolution. `deferred` detaches them from the packet until a future
`deferUntil` (at most seven days away); they can also be assessed early by ID.
Do not treat `watch.pending` as a reliable inbox: its result is capped
(200 events, 20 packets and 200 superseded status history entries), and
`watch.ack` by ID alone cannot assess a fresh unpacketed event; it accepts
only deferred events by ID alone.

### Structured PR snapshots

An adapter with a registered receiver advertises
`capabilities: {structuredPackets: 1}` in `session.bind`. Check that the
daemon echoed that capability before sending `delivery: "structured"` in
`watch.add`: older daemons ignore the new fields. Only the owning adapter can
enroll a structured GitHub PR snapshot watch. Omitted delivery selects chat.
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
the packet, and acknowledge exact IDs only after processing has persisted.
Only the current owning adapter can acknowledge structured packets. A
receiver should preserve admission evidence across reconnects; if uncertain,
report `unknown`, not `not-admitted`. Structured and chat acknowledgments
progress independently. Model-facing Copilot acknowledgment sets `chatOnly`
so model calls cannot bypass a receiver's processing receipt.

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

The receiver handles `packet.deliver` and `packet.reconcile` on the same connection.
Reply `{status: "admitted"}` after durable admission and
`{status: "admitted", processed: [<exact packet event IDs>]}` only after durable
processing. Use stable IDs to deduplicate; load durable receipts by packet ID
when reconciling. If a durable lookup proves the packet was never admitted,
reply `"not-admitted"` in `status`; if the outcome is uncertain, reply `"unknown"`.
The adapter forwards the processing receipt as an exact `watch.ack`; it does not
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
The example shows the packet and waits for you to type `ack` before assessing
the exact IDs that arrived. Stop the example with Ctrl+C.
