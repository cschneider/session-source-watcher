# Evidence kinds

Structured watches deliver typed snapshots of a source to code instead of
text to a model. Evidence is defined by **resource kind**, not by provider: a
GitHub issue and an issue in another tracker both produce `issue` evidence, so
a consumer handles "an issue changed" once for every provider. Built-in and
plugin sources use the same kinds.

| Kind | Schema | Built-in sources | Typical plugin sources |
| --- | --- | --- | --- |
| `issue` | [`schemas/evidence/issue/v1.schema.json`](../schemas/evidence/issue/v1.schema.json) | GitHub issues | Issues of other trackers |
| `change` | [`schemas/evidence/change/v1.schema.json`](../schemas/evidence/change/v1.schema.json) | GitHub pull requests | Changes in other review systems |
| `thread` | [`schemas/evidence/thread/v1.schema.json`](../schemas/evidence/thread/v1.schema.json) | | Chat and discussion threads |

The schemas are generated from
[`src/core/evidenceKinds.ts`](../src/core/evidenceKinds.ts); the daemon
validates every snapshot against them. Receivers negotiate the kinds and
versions they accept; see
[IPC: structured packets](ipc-v1.md#structured-packets).

## Snapshot

A snapshot is a flat object: `kind`, `kindVersion`, `observedAt` (epoch
milliseconds), one entry per core field and an optional `extension`. Every
core field is present and has one of two shapes:

```json
{ "coverage": "complete", "value": "open" }
{ "coverage": "unknown", "reason": "comments-not-read" }
```

`complete` carries a value the read verified. `unknown` means the read could
not verify the field this time; `unavailable` means the value cannot be read,
such as after a failed read. A field the read did not verify is never reported
with an old or guessed value. A provider `null` is a value, not a gap.

A field the provider does not have at all is
`{coverage: "unavailable", reason: "unsupported"}`, never an empty value.
Such a field counts as settled: a snapshot whose other fields are complete is
complete, so the watch's baseline is verified and further snapshots are
`snapshot` events rather than `coverage-gap`.

## Core fields, version 1

### `issue`

| Field | Value |
| --- | --- |
| `state` | `open` or `closed` |
| `resolution` | `completed`, `not_planned`, `duplicate`, `other`, or `null` while open |
| `statusName` | The provider's own status name, for rules finer than `state` |
| `title` | Title, at most 2000 characters |
| `assignees` | Account names of the assignees, sorted; an empty list when unassigned |
| `labels` | Label names, sorted |
| `priority` | The provider's priority name, or `null` |
| `dueDate` | Due date in epoch milliseconds, or `null` |
| `updated` | Last update in epoch milliseconds |
| `latestComment` | `{id, author, updated}` of the most recently updated comment, or `null` without comments |

### `change`

| Field | Value |
| --- | --- |
| `state` | `open`, `closed` or `merged` |
| `draft` | `true` while the change is a draft |
| `headSha` | Identifier of the current head revision |
| `reviewDecision` | `approved`, `changes_requested`, `review_required`, or `null` without a required review |
| `mergeability` | The provider's mergeability value, or `null` once the change is closed or merged |
| `mergedAt` | Merge time in epoch milliseconds, or `null` |

### `thread`

| Field | Value |
| --- | --- |
| `replyCount` | Number of replies |
| `latestReply` | `{id, author, at}` of the newest reply, or `null` |
| `rootAuthor` | Account name of the thread's author, or `null` |
| `latestEdit` | `{id, editedAt}` of the most recently edited message, or `null`; unchanged until another message is edited |

Comment and message text is not part of a snapshot; it travels in `item`
events of the watch's categories.

## Normalization rules

- Core fields have one meaning across providers. A source maps provider values
  to them and documents the mapping.
- `statusName` always carries the provider's own value, so consumers can apply
  finer rules than `state`.
- People are the provider's stable account names, times are epoch
  milliseconds, lists are sorted.

## Built-in mappings

**GitHub issues** (`github.issue`, `issue` v1):

| Field | Mapping |
| --- | --- |
| `state` | The issue state |
| `resolution` | `state_reason` `completed`, `not_planned` or `duplicate`; any other close reason is `other`; `null` while open |
| `statusName` | The issue state (`open` or `closed`) |
| `title`, `assignees`, `labels`, `updated` | From the issue; assignees are logins |
| `priority`, `dueDate` | `unavailable`, reason `unsupported` |
| `latestComment` | Verified by a full comment read, or by a delta read (GitHub's `since`, which covers new and edited comments) on top of a verified value; otherwise `unknown`. A deleted latest comment is reflected after the next full comment read. |

A read whose issue request answered "not modified" returns no snapshot; the
previous revision stays. When a structured watch has no snapshot yet, the
issue is read without its ETag and, without a verified latest comment, its
comments are listed in full. A failed issue read returns a snapshot whose fields
are `unavailable`, reason `state-read-failed`.

**GitHub pull requests** (`github.pull_request`, `change` v1): the pull
request source's own snapshot (see [IPC](ipc-v1.md#version-1-pull-request-snapshots)),
converted for kind-based receivers: `merged` pull requests are `merged`, the
review decision is lowercased, and `mergedAt` becomes epoch milliseconds.
`mergeability` is GitHub's `mergeable_state`; `unknown` while GitHub computes
it. Receivers of version 1 packets keep receiving the original form.

## Extensions

A source may add provider-specific fields in `extension`: a namespaced `type`
(such as `example.tracker`), an integer `version`, and its fields in the same
field format:

```json
"extension": { "type": "sample.record", "version": 1, "priorityScore": { "coverage": "complete", "value": 3 } }
```

A plugin declares its extension and a JSON Schema for it in its manifest; the
daemon validates the extension against that schema and rejects the read's
evidence on mismatch. Consumers that do not know an extension ignore it, and
the daemon compares extension fields like core fields. Fields that several
providers share belong in a new kind version, not in extensions.

## Versioning

Adding an optional core field keeps the kind version; changing a field's
meaning or type, or adding a required field, increases it. The daemon can
produce the current and the previous version of a kind, and a receiver states
the versions it accepts. A structured watch is refused when the receiver does
not accept the source's kind and version. Extensions version independently.
