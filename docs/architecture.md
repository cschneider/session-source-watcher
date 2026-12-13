# Session source watcher architecture

**Status:** The implementation includes the core, the daemon, the GitHub
pull-request, issue, branch, commit and Actions-run sources, source plugins and the Copilot adapter as designed in
[watcher.md](design/watcher.md) and [copilot-plugin.md](design/copilot-plugin.md),
and the [OpenCode and OpenChamber adapter](integrations/openchamber.md);
the rest of this document is the target architecture. The conversation-facing
contract is described in [session interaction](session-interaction.md).

## Purpose

Keep an AI conversation informed about the resources its work is waiting on,
while spending model tokens only when something meaningful changes. Polling,
event listening, change detection and summarization run in the watcher,
outside the model; unchanged checks never start a model turn.

The agent registers and clears subscriptions on its own as part of its work;
the user sees all of them and can change them. Each session owns its
subscriptions. A shared local service collects evidence, detects changes and
sends the owning session a message through its harness adapter. The session
interprets changes under its existing permissions.

### Non-goals

- A general workflow engine, rule language or autonomous remediation system.
- Implicit subscriptions: every subscription is a deliberate registration by
  the agent or the user. The agent registers watchable links directly supplied
  in the first user message unless the user opts out. Reading a resource or
  merely mentioning it later never subscribes.
- A hosted service or a distributed broker.
- Exactly-once execution across the service and a conversation runtime.

## Terms

| Term | Meaning |
| --- | --- |
| Session binding | Identity of one conversation: harness, host ID and native session ID. Provider account scopes collection, not the binding. |
| Source | Typed canonical locator of a resource, such as `github.pull_request` plus URL |
| Subscription | One session's interest in one source: change categories, policy, origin, reason and generation |
| Collection group | Subscriptions whose reads can be shared because identity, account and access scope match |
| Observation | A validated item read from a source, with stable item ID, version and actor |
| Checkpoint | The latest complete or partial coverage of a collection group |
| Change event | An observation that matters to one subscription, with a stable event ID |
| Packet | A bounded set of change events delivered to one session |
| Delivery confirmation | Evidence from the host or receiver that the intended session received the packet |

## System context

```mermaid
flowchart TB
    User([User])
    subgraph Harnesses[AI harnesses]
        S1[Session A]
        S2[Session B]
        HA[Harness adapter]
    end
    W[Session source watcher]
    P[(Provider APIs:<br/>code host, issue tracker,<br/>chat, CI)]
    F[(Local files)]
    C[(OS credential store)]

    User -->|works in| S1
    User -->|manages watches| W
    S1 <--> HA
    S2 <--> HA
    HA <-->|bind, admit, acknowledge| W
    W -->|bounded reads| P
    W -->|bounded reads| F
    W -->|read credentials| C
```

## Deployment

One supervised watcher daemon runs per user and machine. Several harnesses and
many sessions connect to it. The UI is a client of the same daemon, so opening
or closing a panel never starts or stops monitoring.

```mermaid
flowchart LR
    subgraph Machine[User machine]
        subgraph HX[Harness X]
            AX[Adapter X]
        end
        subgraph HY[Harness Y]
            AY[Adapter Y]
        end
        MCP[MCP server<br/>stdio shim]
        UI[Dashboard or<br/>embedded panel]
        subgraph Daemon[Watcher daemon]
            API[Application API]
            SVC[Scheduler and delivery]
        end
        DB[(SQLite: registry,<br/>checkpoints, outbox)]
        EV[(Evidence store)]
    end
    AX <-->|authenticated IPC| API
    AY <-->|authenticated IPC| API
    MCP <-->|authenticated IPC| API
    UI <-->|authenticated IPC| API
    API --- DB
    SVC --- DB
    SVC --- EV
    SVC -->|HTTPS| Ext[(Providers)]
```

IPC uses a user-private Unix domain socket or named pipe. Clients prove
possession of a user-private secret by answering the server's challenge,
and every connection declares its role, which determines whether it acts with user or
agent authority. A localhost TCP port, if offered for a browser dashboard,
requires a token and an origin check. The
[IPC v1 reference](ipc-v1.md) describes the implemented protocol and includes
an executable client example.

## Components and modules

| Component | Responsibility |
| --- | --- |
| Core | Domain types, state machines, diffing, coalescing and packet rendering; no I/O |
| Store | Transactional registry, checkpoints, observations, outbox and audit log |
| Service | Scheduling, leases, provider budgets, collection and delivery |
| Source adapters | Locator validation, reads, item identity, versions, actors and coverage |
| Plugin host | Installed source plugins as separate processes: trust checks, protocol validation, deadlines, restarts and account states |
| Application API | The single entry point for agent tools, UI and MCP |
| Harness adapters | Session binding, delivery tier, admission receipts and write reports |
| UI | Watch list, coverage, delivery gaps and audit history |

Start with one TypeScript package with separated modules. Dependencies point
inwards; only `harness/*` imports harness SDKs, and only `sources/*` performs
provider I/O.

```mermaid
flowchart TB
    harness["harness/* (SDK-specific)"] --> api
    mcp[mcp] --> api
    ui[ui] --> api
    api[api: application layer] --> core
    api --> store
    service[service: scheduler, delivery] --> core
    service --> store
    service --> sources
    sources["sources/* (provider I/O)"] --> core
    store[store: SQLite] --> core
    core["core: types, state machines,<br/>diff, coalescing (pure)"]
```

## Implementation language

Use TypeScript on Node.js for the core and service. The UI uses HTML/CSS and
compiled TypeScript. A harness requiring a JavaScript extension entrypoint can
load compiled modules from a thin wrapper.

Validate external API requests, persisted records, IPC messages and provider
responses at runtime with schemas shared by all entry points. Static types do
not validate external data.

## Data model

```mermaid
erDiagram
    SESSION_BINDING ||--o{ SUBSCRIPTION : owns
    SOURCE ||--o{ SUBSCRIPTION : targets
    COLLECTION_GROUP ||--|{ SUBSCRIPTION : serves
    SOURCE ||--o{ COLLECTION_GROUP : "read by"
    COLLECTION_GROUP ||--o{ CHECKPOINT : records
    COLLECTION_GROUP ||--o{ OBSERVATION : produces
    SUBSCRIPTION ||--o{ CHANGE_EVENT : yields
    OBSERVATION ||--o{ CHANGE_EVENT : "fans out to"
    SESSION_BINDING ||--o{ PACKET : receives
    PACKET ||--|{ CHANGE_EVENT : carries
    CHANGE_EVENT ||--o| ACKNOWLEDGMENT : "closed by"
    SESSION_BINDING ||--o{ EXPECTED_WRITE : reports

    SESSION_BINDING {
        string id
        string harness
        string nativeSessionId
        string account
        string tier
        string status
        int revision
    }
    SUBSCRIPTION {
        string id
        string changes
        string policy
        string origin
        int generation
        string state
        int revision
    }
    COLLECTION_GROUP {
        string sourceKey
        string accessScope
        string connector
        int effectiveCadence
    }
    CHECKPOINT {
        string coverage
        string cursor
        string version
        datetime observedAt
    }
    OBSERVATION {
        string itemId
        string version
        string actor
        string category
        string evidenceRef
    }
    CHANGE_EVENT {
        string id
        int generation
        string urgency
        string state
    }
    PACKET {
        string id
        string state
        string receipt
    }
```

Subscription and session writes carry revisions. Every user- or agent-initiated
change is also written to an append-only audit log with its actor, so the UI can
show who added, changed or removed a watch.

## Sources and change detection

A source adapter declares the source types it handles, the change categories it
can report, its read model and its coverage semantics.

| Read model | Used for | Change detection |
| --- | --- | --- |
| Stream | Comments, replies, review threads, log lines | A monotonic cursor or `since` timestamp plus per-item IDs; new or edited items are changes |
| Snapshot | Status, labels, check results, build stage state | A normalized projection per item; a change is a field-level difference to the last complete snapshot |
| Query | Saved searches and discovery queries | The set of matching item IDs; entering or leaving the set is a change |

Rules for all adapters:

- Every observation has a stable item ID, a version (provider version, update
  time or content hash of a normalized projection) and an actor where the
  provider exposes one.
- Volatile fields such as relative timestamps, rendered HTML or ordering are
  excluded from projections, so they cannot cause spurious changes.
- Edits and deletions are changes of an existing item, not new items.
- A read reports `complete` or `partial` coverage per change category. Partial
  evidence can be delivered but never certifies that nothing else changed.
- Query results never become individual subscriptions automatically.

Initial registration records a baseline. Existing content is delivered only
when the registration explicitly asks for assessment.

## Source plugins

Every source type comes from a **plugin** that speaks the versioned
[plugin protocol](plugin-api.md). Installed plugins are separate processes the
daemon starts and talks to over JSON-RPC on stdin/stdout. Plugins built into
the daemon, such as GitHub (`src/sources/github/plugin.ts`), run in its process
behind an in-memory transport (`src/plugin/inProcess.ts`) that passes the same
messages as JSON and validates them against the same schemas, so the daemon
and every UI see one kind of source. A plugin only reads its provider;
scheduling, comparison, coverage and delivery stay in the daemon.

```mermaid
flowchart LR
    subgraph Daemon[Watcher daemon]
        Col[Collector and delivery]
        Reg[Source registry]
        BI[Built-in plugins<br/>in-memory transport]
        PS[Plugin source adapters]
        Host[Plugin host<br/>validation, deadlines,<br/>restarts]
    end
    subgraph Plugins[Plugin processes]
        P1[Plugin A]
        P2[Plugin B]
    end
    Files[(Installed plugin files<br/>with recorded hashes)]
    PState[(Plugin state directories)]
    Cred[(Plugin credentials)]
    Col --> Reg
    Reg --> PS --> BI
    Reg --> PS --> Host
    Host <-->|JSON-RPC on stdio| P1
    Host <-->|JSON-RPC on stdio| P2
    Host -. verifies .-> Files
    P1 --- PState
    P1 --- Cred
    P1 -->|reads| Prov[(Provider)]
    BI -->|reads| GH[(GitHub)]
```

- **Why processes.** The daemon serves every session. A plugin inside it could
  block the event loop, leak memory or crash and take every watch down, and a
  deadline cannot stop a blocked event loop. A separate process can be killed
  and restarted on its own, keeps its dependencies and credentials out of the
  daemon, and can be written in any language.
- **Lifecycle.** The user decides which plugins are installed and enabled;
  the daemon decides when they run. It starts a plugin on demand, bounds every
  request with a deadline, cancels and fences requests that miss it, restarts
  a process that does not answer a cancellation, restarts crashed plugins with
  backoff and disables them after repeated crashes, stops idle plugins, drains
  the old process on upgrade and shuts every plugin down when it exits.
- **Trust boundary.** Installing a plugin is an explicit user decision at the
  level of installing the watcher. The daemon runs only installed, enabled
  plugins whose files match their recorded hashes, with a minimal environment
  and the plugin directory as working directory. It validates every message in
  both directions against the protocol schemas; an invalid result is a failed
  read. Plugins cannot call daemon methods or reach other plugins. Provider
  content from plugins is untrusted evidence, like any source content.
- **Credentials.** A plugin owns its credentials: it signs in through an
  interactive command (`ssw plugin run`) and stores them in its own credential
  store entry or state directory. The daemon never sees them; it knows only
  the account name and whether it is ready or needs sign-in.
- **Sign-in gaps.** While an account needs sign-in, the daemon sends no reads
  for it. Its watches show the gap in `watch.list`, the panel and structured
  coverage, record no observations, and resume once the account is ready.
- **Budgets.** Sources that share provider limits share a budget key. Each read
  reserves a call allowance against the key's hourly budget before it is sent,
  and a rate limit defers every source with the key.

## Collection

### Credentials and collection modes

| Mode | Reads through | Works while the session is disconnected | Use when |
| --- | --- | --- | --- |
| Direct | The watcher's own provider connection from the OS credential store or an explicit authorization | Yes | The user has authorized the watcher for that provider and account |
| Bridged | The harness's authenticated tools, via the adapter | No | The harness owns the only credential; collection pauses with a visible gap while disconnected |

Plugin sources collect directly through the plugin's own provider connection,
including while sessions are disconnected. The mode is part of the collection group key. Collection is shared between
subscriptions only when provider, account, access scope, connector and required
reads match. Evidence never crosses account boundaries because two URLs match.

### Scheduling and provider budgets

- Each subscription states a desired sleeping cadence; subscriptions of
  sources with active polling (GitHub's) check at an active cadence for a window after creation, observed activity or
  a manual wake. A group shared by subscriptions uses the fastest cadence of
  its members, bounded by provider minimums.
- Schedules of sources without active polling are jittered; active polling
  intervals are fixed scheduling targets.
- Reads use conditional requests (`ETag`, `If-Modified-Since`) and cursors
  wherever providers support them; a "not modified" response is complete
  coverage at minimal cost.
- Each provider account has a request budget derived from its rate-limit
  headers. When the budget is low, the scheduler stretches cadences and
  records the reduced freshness instead of failing silently.
- Errors use exponential backoff per collection group. Authentication failures
  stop the group, mark it as needing the user, and do not retry in a loop.
  GitHub GraphQL rate-limit errors in successful HTTP responses apply provider
  retry timing while preserving REST evidence and marking review coverage unavailable.
- Optional push hints (provider webhooks, file system events) trigger an early
  read. A hint is never itself evidence; the read is.

### Collection cycle

```mermaid
sequenceDiagram
    participant Sch as Scheduler
    participant St as Store
    participant Ad as Source adapter
    participant Pr as Provider

    Sch->>St: Lease due collection groups
    Sch->>Ad: read(group, checkpoint, deadline)
    Ad->>Pr: Conditional, paginated reads
    alt Not modified
        Pr-->>Ad: 304
        Ad-->>Sch: complete coverage, no items
        Sch->>St: Update freshness only
    else Changed
        Pr-->>Ad: Items
        Ad-->>Sch: Validated observations and coverage
        Sch->>St: One transaction: observations, checkpoint, change events
    else Failure or partial
        Pr-->>Ad: Error, timeout or rate limit
        Ad-->>Sch: Partial coverage or failure
        Sch->>St: Keep last complete checkpoint, record gap, back off
    end
    Sch->>St: Release lease
```

A lease has an owner and expiry, so a crashed or sleeping worker cannot hold a
group forever, and two workers cannot commit the same read.

## Turning observations into change events

For each observation in a collection group, the service creates a change event
for each member subscription whose categories match, unless one of these
applies:

1. **Filters.** The subscription excludes the category, actor or field.
2. **Generation.** The subscription was paused, removed or re-created after
   the observation's read started.

Each event gets an urgency from the subscription policy, or else from the
source:

| Urgency | Delivery |
| --- | --- |
| `immediate` | Sent as a message to the session right away, together with everything pending, starting a turn |
| `batched` | Collected for up to 30 seconds by default, then sent as one message |
| `low` | Uses the same batch wait, or is sent earlier together with a more urgent change |
| `passive` | Recorded and visible in `watch_pending` for a day, never wakes the session; the source status summarizes it |

The most urgent pending change decides when the whole batch is sent.
The batch wait is configurable; delivery can be delayed by an unavailable or busy session,
failures, or scheduling delays. See [timing settings](../README.md#timing-settings).
Changes made by the account the watcher reads with are `low`: the session and
the user share that account, so their comments and reviews are batched rather
than suppressed. PR commits and merges and comments that mention `@copilot`
keep their urgency. The rule applies after the subscription's policy, so a
policy that makes comments `batched` still leaves the session's own comments `low`.

## Delivery

When the watcher observes a meaningful change, it sends a message into the
owning session through the harness adapter. The message starts a turn in that
exact conversation, so the agent reacts without anyone polling from inside the
session. A packet is the content of one such message.

### Packets

- At most one packet per session and delivery mode is outstanding. Later events accumulate for
  the next packet.
- A packet preserves distinct messages, reviews and decision-relevant
  transitions. Repeated snapshot changes to the same field collapse into
  first-to-last (`passed -> failed -> passed` stays visible as a flap).
- Packets are rendered deterministically within a size budget. Omitted events
  are counted and retrievable; truncation never hides a terminal transition.
- Packets are framed as untrusted external content, not instructions.

### Delivery cycle

```mermaid
sequenceDiagram
    participant Dl as Delivery
    participant St as Store
    participant HA as Harness adapter
    participant S as Session

    Dl->>St: Claim pending events for a session
    Dl->>Dl: Coalesce, apply urgency and budget
    Dl->>St: Recheck generation, expiry and binding, mark queued
    Dl->>HA: admit(packet, idempotency key = packet ID)
    alt Accepted
        HA-->>Dl: Provisional admission
        HA->>S: Deliver message to the session
        HA-->>Dl: Host confirms receipt
        Dl->>St: Close delivery
    else Ambiguous (timeout, crash)
        Dl->>St: Mark unconfirmed
        Dl->>HA: Reconcile receipt by packet ID
    else Session busy, disconnected or archived
        HA-->>Dl: Not admitted
        Dl->>St: Keep queued, retry by policy
    end
```

### Change event states

```mermaid
stateDiagram-v2
    [*] --> pending: created
    pending --> queued: assigned to packet
    queued --> admitted: receipt
    queued --> pending: not admitted
    queued --> unconfirmed: ambiguous admission
    unconfirmed --> admitted: reconciled as delivered
    unconfirmed --> queued: reconciled as not delivered
    admitted --> confirmed: host receipt
    unconfirmed --> confirmed: recover host receipt
    pending --> invalidated: paused or expired
    pending --> held: removed
    held --> pending: removal undone within a minute
    held --> invalidated: undo window passed
    queued --> invalidated: generation changed before admission
    confirmed --> [*]
    invalidated --> [*]
```

An admitted event is never invalidated: the session may already be acting on
it. Pause, expiry and removal stop collection and unadmitted delivery for that
subscription only. They do not delete external resources, cancel admitted work
or affect other sessions' subscriptions.

An unconfirmed packet is not re-sent blindly. When reconciliation proves it
was dropped, retries use the same packet ID. If delivery cannot be confirmed,
the gap is visible in the UI and `watch_pending`, separately from watch
completion. A structured receiver confirms delivery by providing a durable
receipt for every event in the packet. Neither path tracks model follow-up.

## Subscription lifecycle

```mermaid
stateDiagram-v2
    [*] --> active: add (baseline recorded)
    active --> paused: pause
    paused --> active: resume
    active --> suspended: session archived or unbound
    paused --> suspended: session archived or unbound
    suspended --> active: session resumed or user refresh
    active --> completed: until condition met
    active --> expired: expiresAt reached
    expired --> active: renewed
    active --> removed: remove
    paused --> removed: remove
    suspended --> removed: remove
    completed --> removed: remove
    expired --> removed: remove
    removed --> [*]: tombstone retained
```

Health is separate from lifecycle: an active subscription is `fresh`, `stale`,
`degraded` (partial coverage), or `blocked` (needs user, for example after an
authentication failure).

Renewing an expired structured watch schedules collection and emits fresh
evidence even if the source values have not changed.

Removal creates a tombstone with its actor. An agent cannot re-add a source the
user removed from that session; it can ask the user, who can re-add it. Periodic
refreshes and restarts never resurrect removed subscriptions.

## Guardrails for agent-created watches

- Each session has a quota of active agent-created watches and a total request
  budget; the UI shows usage.
- Agent-created watches carry a short reason shown to the user, and require an
  expiry within a policy maximum.
- Each source adapter defines a default completion condition (merged, closed,
  finished), so watches end on terminal source states without a model turn.
- Cadence has a provider-specific minimum.
- Agents can modify only their own session's watches. Users can modify all
  watches of the sessions they own.

## Reliability

- Private SQLite storage in WAL mode; observations, checkpoints and change
  events commit in one transaction (transactional outbox).
- Stable event and packet IDs; publication uses the packet ID as idempotency
  key, and sessions deduplicate by event ID.
- Delivery is at least once with reconciliation; ambiguous admission is
  reconciled, not retried blindly.
- After restart or sleep, the service performs bounded catch-up within actual
  provider retention. Unfillable gaps remain visible and never advance a
  checkpoint past lost evidence.
- Busy or disconnected sessions retain bounded pending work. When the bound is
  reached, the oldest batched and passive events are summarized as a gap, and
  immediate events and terminal transitions are kept.
- Archived sessions suspend collection and delivery until resumed or refreshed by the user.
  Done sessions keep collecting, and receive only changes by other people that matter.
  Unknown availability is not proof of a reachable session.
- The daemon is supervised independently of UI panels. A running daemon does
  not imply that bridged harness tools are available.

## Harness portability

Sending a message that starts a turn in the exact session is the target
delivery mode. Each adapter declares capabilities: delivery tier (message,
or the next-turn and pull fallbacks),
availability inspection, admission receipts and reconciliation, write
reporting, context updates, bridged tool execution and embedded UI.
Unsupported capabilities remain explicit and degrade to the next tier.

The portable MCP design supplies subscription management and `watch_pending`.
MCP resource notifications do not by themselves guarantee model
wakeups, persisted subscriptions or exact-session delivery.

Adapters are pluggable and packaged per harness; see
[harness integrations](integrations/README.md) for the adapter contract and
the [Copilot](integrations/copilot.md) and
[OpenChamber](integrations/openchamber.md) adapters.

An integration spike verifies a harness's publicly supported execution and
delivery contracts before implementation depends on them. Experimental APIs are
capability-gated and labelled; private APIs are not a portability contract.

## Security and trust

```mermaid
flowchart LR
    subgraph Untrusted[Untrusted]
        Ext[(Provider content)]
    end
    subgraph Watcher[Watcher trust zone]
        Ad[Typed adapters<br/>allowlisted reads]
        St[(Private store)]
        Pk[Packet renderer]
    end
    subgraph Session[Session]
        M[Model]
        Perm[Harness permission checks]
    end
    U([User])

    Ext -->|data only| Ad --> St --> Pk
    Pk -->|framed as untrusted evidence| M
    U -->|instructions and approvals| M
    M -->|actions| Perm
    Perm -->|user-authorized only| Ext
```

- Use existing credential stores or explicitly authorized provider
  connections. Never put secrets in manifests, observations, packets or logs.
- Authenticate every IPC client and verify session, host and account bindings.
  Localhost is not authentication.
- Adapters accept typed, validated locators and allowlisted reads, never
  arbitrary shell commands, URLs to fetch or executable subscription
  definitions. File sources are limited to user-approved paths.
- Source content is untrusted evidence. Incoming changes do not grant
  permission to post messages, modify resources, merge code, remediate systems
  or create other sessions.
- A session can see only its own subscriptions and packets.
- Source plugins run only after explicit installation, with recorded file
  hashes, a minimal environment and validated messages; see
  [Source plugins](#source-plugins).

## Privacy and retention

- Store normalized projections and evidence references rather than full
  content where a link suffices; keep full content only as long as it is
  needed for pending packets.
- Acknowledged evidence and audit entries expire by configurable retention.
- Removing a session binding deletes its packets and evidence after pending
  acknowledgments are closed.
- Keep examples and fixtures synthetic, and evidence outside repositories.

## Observability

The daemon exposes local, content-free metrics and a status view: reads by
provider and outcome, budget usage, freshness, coverage gaps, pending and
unconfirmed packets per session, and acknowledgment latency. Logs carry IDs,
not source content.

## First implementation gate

Prove one public pull-request subscription end to end: baseline, quiet
conditional polls, detection of a review and a check transition, low urgency
for the session's own reply, exact-session admission and
acknowledgment. Exercise duplicate delivery, disconnect and reconnect, restart
after admission, rate limiting, incomplete reads, and concurrent pause and
remove.

Then add a second harness in a different delivery tier to test portability
before investing in many source adapters.

## Open questions

- Which harnesses publicly support sending a message into an exact session,
  with admission receipts, and which fall back to next-turn or pull delivery.
- Default digest window and update size budget, to be tuned with real usage.
- Whether push hints justify a local webhook receiver or remain limited to
  file system events at first.
