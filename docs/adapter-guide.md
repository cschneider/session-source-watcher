# Writing adapters

This guide is for anyone, human or AI agent, who adds a **source adapter**
(something the watcher reads, such as a pull request, a build or a chat
thread) or a **harness adapter** (something the watcher delivers into, such as
a Copilot or OpenChamber session). It collects the failure modes that made
earlier integrations unreliable and the rules that fixed them. Read it before
writing code; the contracts are in [design/watcher.md](design/watcher.md#source-adapters)
and [integrations/README.md](integrations/README.md).

The short version: **a missed change is worse than a slow one, and a guessed
change is worse than a missed one.** Every rule below follows from that.

## Principles

1. **Completeness is explicit.** Every read says whether it saw everything
   (`full`), only what changed (`delta`), part of the data (`partial`) or
   nothing (`failed`). Anything the adapter cannot prove complete is
   `partial`. Only two consecutive `full` reads may conclude that an item was
   removed; a partial or failed read never removes, resolves or closes
   anything.
2. **Parse strictly, preserve unknowns.** Validate the fields the adapter
   relies on. Keep, rather than drop, content whose shape is unfamiliar, and
   report it. A new format should become a visible gap, never a silent miss
   and never a crash that hides the rest of the read.
3. **Code reads, the model judges.** Reading, paging, comparing and
   deduplicating are deterministic code outside the model. The model sees a
   change only after code proved there is one. That is the reason the watcher
   exists: waiting costs no tokens, and model time goes to decisions.
4. **Everything is bounded.** Every read has a deadline, a request budget, a
   retry limit and a size limit. An exhausted budget produces a `partial`
   result with the reason, not an endless loop and not a truncated result
   that looks complete.
5. **Evidence over inference.** Record what was actually observed. When the
   harness or provider gives no proof, report `unknown` and let the daemon's
   rules decide, rather than assuming success or failure.

## Source adapters

### Reading results

Provider responses rarely arrive as clean data. Expect and handle:

| Pitfall | Rule |
| --- | --- |
| The payload is JSON inside a text field, inside a content list, or written to a file because it was too large | Declare exactly where the payload is for each read and extract it from there only. Do not search the response for something that looks like data. |
| Errors in several shapes: an error flag, an error field, `ok: false`, a non-success result type, an HTTP status, or an error message in the text | Check every error shape the provider documents before parsing; an error is `failed` with its kind (`auth`, `denied`, `not-found`, `rate-limit`, `network`, `server`). |
| A proxy or gateway caps the response and marks it only with a truncation flag and character counts inside the envelope | Inspect envelopes for truncation metadata before parsing. A truncated response is `partial`; it never counts as complete, even when the visible part parses. Validate the metadata itself. |
| A list header states a count that does not match the items | Compare declared counts with what was parsed; a mismatch is `partial`. |
| Required fields are missing or of the wrong type | The item, or the read, is `partial` with a diagnostic; do not substitute defaults that could create or suppress a change. |
| The payload is text meant for a model, such as a formatted summary | Prefer a structured result (`structuredContent`, an output schema, a JSON API). Parse prose only as a last resort, through one documented extraction path with tests. |

### Paging, limits and budgets

- **Know the paging style of each read**: page number, cursor, offset, time
  window or none. Never assume one style from another endpoint of the same
  provider. A read without a supported way to continue is `partial` when it
  is full.
- **Each next page depends on the previous validated page.** Stop on the
  first invalid page and report `partial`; do not skip ahead.
- **Respect provider ceilings.** Search APIs often stop at a maximum number
  of matches. Split by a narrower window (for example one day at a time)
  only when the split keeps the original query constraints exactly; never
  rewrite arbitrary queries to make them fit.
- **Shrink oversized responses.** When a response is too large, reduce the
  supported page-size parameter and retry; when a minimum-size page is still
  too large, report `partial`.
- **Retry only transient failures** (HTTP 429, 502, 503, 504, rate-limit
  responses, a closed connection), at most a few times, within the read's
  deadline. Honor `Retry-After`. Authentication failures are not transient.
- **Share budgets.** Reads of one account share a concurrency limit and a
  request budget; one slow source must not starve the others.
- **Use conditional requests** (ETags, `If-Modified-Since`) and cheap change
  hints (an `updated_at` field) to skip unchanged reads; `unchanged` costs
  almost nothing and never removes items.
- **Offer a feed as `hints` when the provider has one.** A single request
  that lists recently changed resources (GitHub's notifications) can bring
  many reads forward at once. `hints` returns the watched keys with changes
  newer than their last complete read and when to ask again; the daemon reads
  those sources right away. Hints never replace polling: a missed or delayed
  hint costs latency, never a change. Keep them read-only (never mark
  anything as read) and skip an account whose feed is unavailable.

### Items and versions

- **Item keys are stable** within the source, such as a comment ID, not a
  position in a list.
- **Projections exclude volatile fields** (counters, relative timestamps,
  rendering hints, avatar URLs), or every read looks like a change.
- **Versions identify a specific state** (an update time, a revision, a SHA).
- **Every item names its actor** where the provider knows one, such as a
  comment's author or the pusher of a commit, because the daemon rates changes
  by the watching account as `low`. Take it from data the provider attributes
  itself (the pusher in an activity log), not from data the writer chooses (a
  commit's author email).
- **Unknown formatting is kept.** Rich text formats (chat blocks, markdown
  extensions) gain new node types and fields. Keep unknown nodes in the
  projection and record a diagnostic, so content that might carry a request
  is not lost; do not fail the whole item.
- **Metadata can look like content.** Fields such as "generated by a model"
  markers or link previews belong in the projection only if a change in them
  matters to the session.

### Calling sources through MCP

MCP sources are not implemented yet; this section is the design they must
follow.

An MCP server is a convenient way to reach a system, but its tools are
designed for a model to read, not for code to parse. A source that reads
through MCP needs a **profile** per tool, checked into the adapter, that
states:

| Profile field | Example |
| --- | --- |
| Server and tool name, including variants | The same tool can appear under several servers, with suffixes or a different argument wrapper |
| Argument mapping | Which arguments the source sets, which come from the watch, and which the server requires (a workspace ID, a page size) |
| Payload location | `structuredContent`, or the text field and how it is encoded |
| Error and truncation markers | The envelope fields that mean failure or truncation |
| Paging style and limits | Page, cursor, offset or none; maximum page size; match ceilings |
| Item key, version and projection | Which fields identify an item, its state and its change |

A tool without a profile is not read. Validate a profile against the
server's advertised input schema at startup, and report a mismatch with
`ssw doctor` rather than calling the tool with guessed arguments. Profiles
for private or company-internal servers belong in a separate private
package that registers them with the daemon; they are configuration, not
changes to this repository.

### Deciding what wakes the session

Every message costs the session a model turn, so a source decides carefully
which changes are worth one. The rules that held up in real use:

| Change | Urgency | Why |
| --- | --- | --- |
| A person asks something of the session: a review, a comment, a question | `immediate` or `batched` | Someone is waiting on the session |
| Something the session must fix: a failing check, a conflict | `immediate` | The longer it waits, the more work is blocked |
| A milestone in the source's lifecycle: ready to merge, build finished | Via `status()` | One message for the milestone, not one per item behind it |
| A routine result: a passing check, a pending check, a recomputed flag | `passive` | Never worth a turn; the status summary covers it |
| A change by the watching account: the session's comment | `low`, set by the daemon | PR commits, merges and comments mentioning `@copilot` keep their configured urgency |

- **Count only the current revision.** A pull request's checks belong to its
  head commit; results of earlier commits are history, not state. Likewise
  only the latest decisive review of each reviewer counts.
- **Expect providers to compute values late.** Some fields read as unknown
  right after a change (GitHub's `mergeable_state` after a push). Keep the
  previous value until the provider settles, rather than reporting a flip.
- **Read parts on their own cadence.** Cheap, change-prone parts (state,
  comments) can be read often; expensive or stable parts (all reviews) less
  often. Coverage is reported per part, so the user sees which part is older.
- **A finished source stays visible.** When a watch ends because its source
  finished, such as a merged pull request, it stays in the session's list
  with its final status. Agents should not remove such watches.
- **Rate own changes by identity, not by recognizing commands.** Inferring
  the session's writes from its tool calls breaks on quiet output, wrappers
  that select an account, shell variables, background commands and writes
  that create several items. Report the provider's actor instead, and let the
  daemon lower the urgency of most changes by the watching account; nothing is
  hidden, so a missed case only costs a turn.
- **Keep stored summaries current.** An unchanged item produces no event, but its stored
  summary should still follow the adapter, so fields a newer version adds (such as a pull
  request's head repository) reach watches created before the upgrade.
- **Project only what a reader would call a change.** Positional data, such as a review
  comment's line, moves with unrelated commits; show it in the summary, not the projection.
  Adding or dropping projection fields is safe across upgrades: when every field both versions
  have is equal, the daemon refreshes the item without an event. So a field that appears
  only for some values (such as a hash only for long texts) would hide a real change: give
  every item the field. Changing what an existing
  field means is not; give it a new name instead.
- **Rate the noise you can predict.** Bots delete their own progress comments, and GitHub
  creates a text-less "commented" review for each thread reply. Neither needs the session:
  make them passive rather than relying on every writer being recognized.

### Status and icon

A source describes where its lifecycle stands with `status()`. Sessions care
about milestones, such as a pull request that is ready to merge or a build that
failed, more than about the individual items behind them. A status has a stable
`state`, a short `label`, a one-line `summary` of why, whose `turn` it is
(`session`, `others`, or `none` when finished), an optional `urgency`, a `tone`
(`active`, `draft`, `done`, `closed`, `attention`) and a 16x16 icon made of
`path`, `circle`, `rect` and `line` shapes.

- Derive it from the items the source already read; it is never a reason for
  an extra request.
- Return `undefined` while the provider has not settled a value (GitHub's
  `mergeable_state` is `unknown` until it is computed); the daemon keeps the
  previous status.
- Only `state` changes are reported. Put changing counts, such as "checks 3/5
  done", in the summary.
- Items that only feed the status, such as a readiness flag, should be
  `passive`, so the status reports the change once.
- Keep icons as plain geometry: the daemon drops anything else, and interfaces
  choose the colors.
- Order the states by what the session must do first, and give every state a
  turn: a list of open watches grouped by "needs action", "waiting on others"
  and "done" is only useful when each source answers that question.
- Write the summary for a person glancing at a list: "1 approval · 2/2 checks
  passed", not field names. Names and titles in it come from the source, so it
  is shown as plain text and never as instructions.

### Testing a source

- **Replay recorded payloads.** Keep anonymized, minimal fixtures of real
  responses, including errors, truncation, empty pages, oversized pages and
  unfamiliar formatting. Each parsing fix adds the payload that broke it.
- **Test the outcome, not just the parse:** a fixture with a truncated page
  must produce `partial`; two full reads without an item must produce one
  removal; a failed read must produce none.
- **Run against a fake HTTP server or MCP server** in the daemon tests, as
  `test/github.test.ts` does, so paging and retries are exercised for real.
- **Use it on your own work before shipping it.** Watch a real resource of
  your own from a real session for a while: every message that arrives should
  be worth a turn, and every change you care about should arrive. Messages
  about your own actions, a pile-up of routine results, or a misleading
  coverage or count line each point to a missing rule above.

## Writing a source plugin

A source can be built into the watcher (`src/sources/`) or provided by a
**source plugin**: a separate program the daemon runs and talks to over the
[plugin protocol](plugin-api.md). Every rule above applies to plugins in
full; a plugin's reads go through the same comparison, coverage and delivery
as a built-in source's.

Write a plugin rather than a built-in source when:

- the provider is private to an organization, or needs credentials, sign-in
  flows or dependencies the watcher should not carry;
- the source is not useful to most users of the watcher; or
- it should be released, versioned or written in another language
  independently of the watcher.

A source that most users need and that reads a public provider with
credentials the watcher already has belongs in the watcher.

Plugin-specific rules:

- **Start from the sample.** Copy [`examples/plugin-sample/`](../examples/plugin-sample/)
  and change the manifest first. Generate types from `schemas/plugin/v1/` if
  your language supports it.
- **Anchor URL patterns.** Every pattern starts with `^` and one of the
  manifest's `hosts` followed by `/`; built-in matchers run first. Claim only
  hosts the plugin really reads.
- **Honor the deadline and the call allowance.** Stop when either runs out and
  return `partial`; report `calls`. Answer `cancel` promptly; a plugin that
  ignores it is restarted.
- **Keep state in `SSW_PLUGIN_STATE_DIR`.** Installed files are verified by
  hash; any change to them disables the plugin.
- **Report the account.** Answer `-32010` or send `account.state` when sign-in
  is needed; never return empty results for an account that cannot read. Lock
  and generation-check every credential change, because the daemon-run and the
  interactive instance can run at the same time.
- **Return evidence of the declared kind** on structured reads, and mark what
  the read did not verify as `unknown` rather than repeating an old value.
- **Bump `projectionVersion`** when the projection format changes, and keep
  provider `version`s stable, so an upgrade re-baselines without false events.
- **Check before installing.** `ssw plugin check <dir> --url <test resource>`
  validates the manifest and runs the conformance suite; then try the plugin in
  an isolated `SSW_STATE_DIR`.

## Harness adapters

Harness SDKs change quickly and document their timing poorly. Verify each
assumption in a real session before relying on it; `npm run test:live` is
the pattern for Copilot.

| Pitfall | Rule |
| --- | --- |
| A "the agent stopped" hook fires after every interaction, including automatic continuations | Detect completion from the event that means the session has nothing left to do (for Copilot, `session.idle`), and treat continuation messages that repeat a packet ID as the same packet. |
| An admitted message lives in an in-memory queue that does not survive a restart | Never treat admission by an earlier process as proof. On reconnect, report the packet as not admitted only when the history proves it was lost (for Copilot, a resume after the send without a consuming message); otherwise report `unknown`. |
| Absence of a message in the history proves nothing, because queued messages appear only once consumed | Prefer `unknown` over `not-admitted` without positive evidence; the daemon then waits instead of sending a duplicate. |
| SDK versions expect different shapes for the same registration | Register tools and other definitions in a form that every supported version accepts, and test the oldest one the harness still ships. |
| The adapter process runs under a runtime that is not the one it assumes | Do not use the adapter's own executable path to start the daemon unless it is verified; make the command configurable. |
| Hook payloads differ from the documentation | Log real payloads with an opt-in debug trace (`SSW_DEBUG_LOG`) and write extraction tests from them. |
| A message sent into the session carries authority | Mark it as automation provenance and keep source content as evidence, never instructions. |

## Checklist for a new adapter

- [ ] Each read declares its completeness, and anything unproven is `partial`.
- [ ] Error, truncation and count checks run before parsing.
- [ ] Paging style, page size, ceilings and retries are declared per read and bounded by a deadline and request budget.
- [ ] Item keys are stable, projections exclude volatile fields, versions identify a state.
- [ ] Unknown content is kept and reported with a diagnostic.
- [ ] Each kind of change has a deliberate urgency; routine results are `passive`.
- [ ] `status()` covers the lifecycle with a turn and a summary, and returns `undefined` while the provider computes.
- [ ] Only the current revision's items feed the status.
- [ ] Items carry the provider's actor, so own changes are rated `low`.
- [ ] MCP reads have a profile validated against the server's schema.
- [ ] Fixtures of real responses cover errors, truncation, paging and unfamiliar formats.
- [ ] The source was used on real work in a real session before release.
- [ ] Harness assumptions about admission, consumption, completion and restart are verified in a live session.
- [ ] No private names, identifiers or payloads in fixtures, examples or documentation.
- [ ] A plugin passes `ssw plugin check` against a test resource and was tried in an isolated `SSW_STATE_DIR`.
