# Session source watcher

![A radar sweeps over pull requests, builds, chat and issues. One blip, PR #42, sends a message to an AI session, which spent no tokens while waiting.](docs/assets/hero.svg)

**Your AI session keeps an eye on the work it is waiting for, and spends tokens
only when something actually happens.**

## Quick install

**OpenChamber:** in **Settings → Extensions → Add extension**, paste

```text
https://github.com/cschneider/session-source-watcher.git#release
```

and choose **Allow and enable**. New releases are offered as updates on the same page.

**GitHub Copilot:**

```sh
copilot plugin marketplace add cschneider/session-source-watcher
copilot plugin install session-source-watcher@session-source-watcher
```

Copilot extensions are experimental: start with `copilot --experimental`. `copilot plugin update
session-source-watcher` picks up new releases. Details: [OpenCode](docs/integrations/openchamber.md) ·
[GitHub Copilot](#try-it-with-github-copilot).

**Release candidates:** to get release candidates as well as releases, install from
`https://github.com/cschneider/session-source-watcher.git#next` in OpenChamber, or `session-source-watcher-next@session-source-watcher` in
Copilot, instead of the regular channel. Both channels receive every release.

![OpenChamber with the Watches panel: a release run's failing job arrives in the chat while a pull request, an issue and a finished deployment are watched alongside it.](docs/assets/openchamber-watches.png)

*The Watches panel in OpenChamber, with example data. Regenerate with `npm run build && npm run package:opencode && node scripts/readme-screenshot.mjs`.*

Real work waits on other people and other systems: a reviewer, a CI run, a
colleague in a chat thread, the reporter of an issue. Today an AI session either
forgets about them the moment the conversation goes quiet, or spends model turns
polling things that have not changed.

Session source watcher gives every conversation a small, visible watch list
that the agent keeps for you. When the agent opens a pull request, starts a
build or asks someone a question, it adds a watch on its own, and removes it
again when the work is done. You do not have to ask. A local service checks
those resources outside the model, by polling them or listening for events,
and the moment it observes a meaningful change, it sends the owning session a
message. The message arrives in the conversation like a new turn, and the agent
picks the work back up with its full history and context. The session decides
what to do, with the same permissions it already has. You can see, change,
pause and remove every watch at any time.

When your first message contains watchable links, the agent immediately adds
each linked resource to the session's watch list, including sources from installed
plugins. You can opt out in that message. Links found in fetched content and
later mentions do not automatically start watches, and user-removed watches stay
removed.

Each source in the Watches panel shows its latest observed update with a link and
its age. Delivered updates stay visible; unchanged polls do not replace them.

## At a glance

```mermaid
flowchart LR
    U([You])
    subgraph H["AI harness: Copilot, OpenChamber, ..."]
        S[AI session]
        A["Harness adapter<br/>(pluggable)"]
        S <-->|"watch tools"| A
    end
    UI[Watch list UI]
    W[Watcher service]
    R[(Issues, PRs, builds,<br/>threads, files)]

    U -->|asks for work| S
    U -->|view, change, remove| UI
    A <-->|"adds and manages watches"| W
    UI --> W
    W -->|"polls or listens<br/>outside the model, no tokens"| R
    W -->|"on change: packet"| A
    A -->|"sends a message<br/>into the session"| S
```

The harness adapter is the only part that knows the AI harness. It gives the
agent its watch tools and turns the watcher's packets into messages in the
right conversation. Supporting another harness means writing another adapter;
see
[harness integrations](docs/integrations/README.md).

## Waiting costs no tokens

Watching happens entirely outside the model. A small local service polls the
resources with cheap conditional requests, or listens for events where a
provider or the file system offers them. Checking a pull request a hundred
times while nobody touches it costs a hundred tiny HTTP requests and zero
model tokens.

| | Agent polls by itself | Session source watcher |
| --- | --- | --- |
| Who checks | The model, in a turn | A local service, outside the model |
| Cost per unchanged check | A model turn: prompt, context and tool output tokens | One conditional request, no tokens |
| Cost while nothing happens for hours | Grows with every check | Zero tokens |
| When tokens are spent | Every check | Only when the watcher sends the session a message |
| What the model reads | Full tool output each time | A compact summary of what changed |

The model wakes up only when the watcher sends it a message worth reading, and
that message is already reduced to the changes that matter.

**Status:** The daemon, GitHub pull-request, issue, branch, commit and Actions-run watching, the `ssw`
command line and the GitHub Copilot extension are implemented. Other sources,
the MCP server and further harness adapters are designed but not built yet.

## What it feels like

> **You:** Fix the login bug, open a pull request and take care of the review
> feedback.
>
> **Agent:** Done, the pull request is open. I'll keep an eye on it and pick
> it up again when the reviewers respond.

*Two hours pass. Nothing runs in the conversation, and no tokens are spent.*

> **Watcher:** News on your pull request: Sam asked for a change, and one test
> now fails.
>
> **Agent:** Sam is right, and the failing test is caused by the same problem.
> I fixed it, added a test and replied to Sam. Still watching.

*The next morning.*

> **Watcher:** The pull request was merged.
>
> **Agent:** Merged. Nothing left to wait for, so I stopped watching it.

You never asked the agent to watch anything. It started watching because it
was waiting for a review, and stopped when the work was done. The news arrived
in the same conversation, so the agent knew exactly what it was working on.
And the decision to fix the code came from your request, not from the watcher.

## What you can watch

| Resource | Typical changes | Useful for |
| --- | --- | --- |
| Pull request | reviews, comments, checks, state | Following a change through review and merge |
| GitHub Actions run | job failures, approvals, final conclusion | Waiting for a release, dispatched or scheduled run without a pull request |
| Other build or deployment run | stage results, final status | Waiting for a long pipeline without polling |
| GitHub issue | comments, issue changes, activity | Waiting for a reporter's answer |
| GitHub commit | commit statuses and check runs, final result | Waiting for a CI build reported on a merge commit, such as Jenkins |
| GitHub branch | head changes, non-fast-forward updates, deletion and recreation | Waiting for upstream changes without a PR |
| Chat thread | new replies | A question asked to a colleague |
| Local file or log | appended lines, content changes | A long-running local job |
| Saved query | new matching items | Triage of newly filed issues, without auto-subscribing to each |

GitHub pull requests, issues, branches, commits and Actions runs are built in. Other resources come from
[source plugins](#source-plugins).

To watch a GitHub Actions run, pass its URL
(`https://github.com/owner/repo/actions/runs/<id>`; a `/job/<id>` URL watches the
same run) to `ssw add` or `watch_add`. A failed job is reported at once with its
failing step and first error annotation; a waiting approval and a failed or
cancelled run are reported at once, a successful run within the batch wait. The
watch ends when the run completes, or when it was deleted. A re-run of a finished
run needs the URL added again; `/attempts/<n>` watches that one attempt only. A run
that already finished when the watch is added is reported once. Agent watches of
runs expire after at most three days. Pull-request checks are covered by the pull
request watch.

To watch the CI results of one commit, pass its URL with the full SHA
(`https://github.com/owner/repo/commit/<sha>`, also on GitHub Enterprise Server
hosts) to `ssw add` or `watch_add`. The watch reads the commit's combined commit
status, one entry per context such as `continuous-integration/jenkins/branch` with
its target URL (shown as a labeled external link), and its check runs, of which only the latest run per name in each check suite counts.
A failing status or check is reported at once; when every status and check has
completed, a failed result is reported at once and a successful one within the
batch wait, and the watch ends. A commit with no statuses or checks yet keeps
waiting. Pass `policy.until: []` to keep following the commit after completion,
for example for a later deployment status. A commit whose checks had already
completed when the watch is added is reported once. Agent watches of commits
expire after at most three days.

To watch a branch, use its repository and exact, case-sensitive branch name in
`ssw add https://github.com/owner/repo/tree/release/next` or pass that URL to
`watch_add`. The first successful read establishes the baseline without a
notification. Later head changes are reported immediately with the previous and
current commit IDs and a comparison or commit link. If GitHub cannot compare the
commits, the notification reports the head change without claiming it was a
force-push. Polling observes head states, not every push between reads.
Deletion does not end the watch: it can also report recreation. Branch watches
use chat delivery and the usual pause, resume, removal and expiry controls.

Updates report what changes after a watch's first read, not the state that read
found. `watch.add` (and `watch_add`) waits up to eight seconds for the first read of
a new chat watch and returns its result: `checkedAt`, coverage and status show,
for example, that checks already passed. When the read takes longer, `checkedAt`
is null and the watch continues as usual.

New GitHub watches check every 30 seconds for 10 minutes.
Any observed change in a watch's selected categories restarts its active window.
After 10 minutes without a change it sleeps and checks every 5 minutes. Click
the moon icon in the Watches panel to wake it for another 10 minutes. Notification
hints can bring checks forward; rate limits and failures can delay them.
New PR commits and merges are delivered immediately when observed, including
those made by the watching account.

### Timing settings

Set optional per-user timing defaults in `settings.json` in the watcher state
directory (`~/Library/Application Support/session-source-watcher` on macOS;
`$XDG_STATE_HOME/session-source-watcher` or `~/.local/state/session-source-watcher`
elsewhere). `SSW_STATE_DIR` overrides this directory. This file is separate from
the extension's activation configuration. For example:

```json
{
  "batchSeconds": 30,
  "githubIssuePollSeconds": 300,
  "githubPullRequestPollSeconds": 300,
  "githubWorkflowRunPollSeconds": 60,
  "pollSeconds": { "sample-record": 600 },
  "activePollSeconds": 30,
  "activeWindowSeconds": 600
}
```

The timing values are whole seconds:

- `batchSeconds`: maximum scheduled wait for batched and low-priority changes (5–30).
- `githubIssuePollSeconds` and `githubPullRequestPollSeconds`: sleeping intervals
  for issues and pull requests respectively (30–86,400).
- `githubWorkflowRunPollSeconds`: sleeping interval for Actions runs (30–86,400).
- `pollSeconds`: sleeping interval per source type (30–86,400), for any source,
  including plugins; without it a source type sleeps for its plugin's default
  cadence (GitHub: 300 s for issues and pull requests, 60 s for runs). It wins over the three GitHub keys above, which are aliases for
  `github.issue`, `github.pull_request` and `github.workflow_run`.
- `activePollSeconds`: check interval during an active window (30–86,400).
- `activeWindowSeconds`: time after starting, waking, or observing activity before
  sleeping (30–86,400).

Two optional keys keep plugins current. `pluginList` is the absolute path of a plugin
list, and `pluginSyncHours` (1–168, default 6) is how often the daemon syncs it; see
[published releases and plugin lists](docs/plugin-api.md#published-releases-and-plugin-lists).

### Watch lifecycle settings

Four optional keys decide when watches stop and when finished
records are deleted:

- `archivedWatchExpiryDays` (1–365, default 7): watches of an archived session stay
  suspended (or paused, if they were paused) this long and then expire with reason
  `session-archived`. Watches of a session marked done keep watching for the same time and
  then expire with reason `session-done`. Resuming the session, or a user's refresh, reactivates
  suspended watches before that; paused watches stay paused. Archiving a done session keeps its clock.
- `completionSignal` (default `true`): when
  [Session Completion State](https://github.com/cschneider/session-completion-state) is
  installed, the daemon reads its store (`completion.sqlite` in `COMPLETION_STATE_DIR` or the
  platform default) every few seconds. A bound session whose completion record gets an outcome
  (`completed`, `abandoned` or `not-ours`) is marked done; reopening the record (the outcome is
  cleared) resumes it, as does a new user prompt (watcher updates and other synthetic messages do not count). An outcome the record already had when the watcher
  first read it changes nothing. Without the store, or with `false`, sessions are marked done only
  by their harness.
- `disconnectedWatchExpiryDays` (1–365, default 14): watches of a session that has
  not reconnected for this long expire with reason `session-gone`.
- `finishedWatchRetentionDays` (1–3,650, default 30): removed, expired and completed
  watches, and collectors no watch needs any more, are deleted after this long,
  once their pending deliveries have finished.

A collector stops polling and completes once none of its watches is active, paused
or suspended and no removal can still be undone; adding or restoring a watch reopens
it. The record that the user removed a watch is kept, with its collector's row but
without its data, so agents still cannot watch that source again. `ssw prune` lists
watches no longer needed and, with `--apply`, removes them; each removal can be
undone for a minute like any other.

Omitted values use the defaults shown. Invalid JSON, unknown keys and out-of-range
values prevent the daemon from starting; the startup error identifies the file.
Settings are read on daemon startup, so restart the daemon to apply changes.
Existing watches are updated as well.

Collectors shared by watches use the shortest requested interval. If any watch
is active, its group uses the shorter of that interval and `activePollSeconds`;
each watch's active window is tracked separately. A watch's explicit cadence
replaces its sleeping default, subject to the source minimum. GitHub notification
hints are checked separately, normally once per minute per source type and
account, and can trigger earlier reads. Rate-limit backoff and low-budget
throttling can delay reads. The wait
values are scheduling targets: a five-second delivery tick, busy or disconnected
sessions, failures, and machine sleep affect when a message actually arrives.
Immediate events or large batches can be sent sooner.

GitHub issue watches follow state, title, description, labels, assignees,
milestone, comments and timeline activity. Issue watches finish when closed by
default. When an existing comment or timeline history exceeds 1,000 entries,
the watch starts tracking that category from its creation time instead of
traversing the old history. GitHub timestamps have second precision, so activity
in the same second as watch creation can be included. Historical assessment then omits that category's
older entries, and those oversized histories cannot detect deleted comments.
Other histories use incremental reads and a daily full reconciliation to detect
deletions. Incremental traversals read at most 10 pages per tick and resume
until complete, with coverage partial until the watermark advances. Unrecognized
timeline events are retained as generic activity without event-specific details.

## Source plugins

A source plugin adds resource types, such as another issue tracker or chat
system, without changing the watcher. Each plugin runs as its own process,
started, restarted and stopped by the watcher daemon; it only reads its
provider, and keeps its own credentials. Its watches work like built-in ones:
the same baselines, coverage, delivery and controls.

- [Jira REST](plugins/jira/README.md) watches Apache Software Foundation Jira anonymously and supports additional Jira Server or Data Center instances with optional macOS Keychain PATs.

```sh
npx ssw plugin check ./my-plugin --url <test resource>  # manifest and conformance checks
npx ssw plugin install ./my-plugin                      # an explicit trust decision
npx ssw plugin run my-plugin connect                    # its interactive sign-in, if it has one
npx ssw sources                                         # GitHub and plugins: state and connections
npx ssw connections                                     # each source and account: auth, budget, watches
npx ssw plugin list                                     # installed files and their state
npx ssw plugin disable my-plugin | enable | remove
```

Installing a plugin trusts it like installing the watcher. The daemon runs
only installed, enabled plugins whose files are unchanged since installation.
When a plugin's account needs sign-in, its watches show the gap and resume
after you sign in. The [plugin API](docs/plugin-api.md) describes the
protocol, with JSON Schemas and an OpenRPC document under `schemas/` and a
runnable [sample plugin](examples/plugin-sample/). Structured watches deliver
typed [evidence kinds](docs/evidence-kinds.md) shared by every provider.

## How it works

The steps behind the [overview diagram](#at-a-glance):

1. **Watch.** The agent adds a watch whenever it starts or waits on
   something: a pull request it opened, a build it triggered, a question it
   asked. You can add watches too. Each watch states the changes that matter
   and when to stop.
2. **Baseline.** The watcher records the current state, so existing content
   does not trigger a flood of updates.
3. **Wait without tokens.** The watcher polls with conditional requests and
   cursors, uses cheap change feeds such as GitHub's notifications to read a
   changed source right away, or listens for events, entirely outside the model. Unchanged
   checks only update freshness and never start a model turn.
4. **Message the session.** When the watcher observes a meaningful change, it
   sends the owning session a message: one compact summary of everything that
   changed, with exact event IDs. The message starts a turn in that exact
   conversation; if the agent is mid-turn, it arrives at the next turn
   boundary.
5. **Confirm delivery.** The host or receiver confirms the handoff. The
   watcher does not track the session's response to the update.
6. **Clean up.** A watch ends by itself when its resource reaches a final
   state, such as merged, closed or finished, or when it expires. The agent
   also removes watches it no longer needs.

## Principles

- **Automatic, but visible.** The agent manages watches for the work it is
  waiting on, without being told. Every watch is a deliberate, visible
  registration; merely reading or mentioning a resource does not create one.
- **You stay in control.** You see every watch, who added it and why, and can
  change, pause or remove it. A watch you removed is not re-added behind your
  back.
- **Self-cleaning.** Watches complete on final states, expire, and are removed
  by the agent when the task is done.
- **Session-owned.** Each watch belongs to one conversation; you and the agent
  share one list.
- **Tokens only for changes.** Polling and listening run outside the model;
  no model turn without a meaningful change.
- **Honest.** Failed or partial reads are shown as coverage gaps, never as
  "nothing changed".
- **Durable.** Changes survive restarts, sleep and disconnected sessions.
- **Evidence, not authority.** Incoming content is untrusted data and grants no
  permission to act.
- **Local-first and harness-neutral.** Private local storage, no required
  hosted service, thin adapters per AI harness.

## Learn more

- [Session interaction](docs/session-interaction.md): the conversation
  contract, tools, change messages and delivery confirmation.
- [Architecture](docs/architecture.md): components, data model, change
  detection, delivery guarantees and security.
- [Harness integrations](docs/integrations/README.md): the pluggable adapter
  contract, with pages for [GitHub Copilot](docs/integrations/copilot.md) and
  [OpenChamber](docs/integrations/openchamber.md).
- [Watcher design](docs/design/watcher.md) and
  [Copilot plugin design](docs/design/copilot-plugin.md): concrete modules,
  storage, protocol and algorithms for the first release.
- [Writing adapters](docs/adapter-guide.md): rules and pitfalls for new
  source and harness adapters, with a checklist.
- [Source plugin API](docs/plugin-api.md) and [evidence kinds](docs/evidence-kinds.md):
  building a source plugin, and the typed evidence structured watches receive.
- [Prior art](docs/prior-art.md): how related public projects are built and
  what this design takes from them.

## Try it with OpenCode or OpenChamber

Install the opt-in [OpenCode and OpenChamber adapter](docs/integrations/openchamber.md)
so watcher updates start a turn in the watched session. OpenChamber adds a Watches
panel to inspect and manage the session's watches.

## Try it with GitHub Copilot

Requirements: Node.js 22.13 or later on `PATH`, and the GitHub CLI signed in
(`gh auth login`, plus `gh auth login --hostname <host>` for GitHub Enterprise
Server), whose credentials the watcher uses to read pull requests, issues, branches, commits and Actions runs.

Install it from the plugin marketplace (see [Quick install](#quick-install)), or download `extension.mjs` and `ssw.mjs` from the
[latest release](https://github.com/cschneider/session-source-watcher/releases/latest),
check them against `SHA256SUMS`, and put both in
`~/.copilot/extensions/session-source-watcher/`. Or build from a clone:

```sh
npm ci
npm run install:copilot      # builds and copies the extension to ~/.copilot/extensions
```

Copilot extensions are experimental: start the CLI with `copilot --experimental`
or turn experimental features on with `/settings experimental on`. In a new
session, ask the agent to open or watch a pull request or issue. The extension starts
the watcher daemon on demand; `ssw` manages it from a terminal:

```sh
npx ssw doctor                     # credentials, socket, daemon and collectors
npx ssw sessions                   # sessions the daemon knows
npx ssw list --session <id>        # a session's watches, with origin and coverage
npx ssw pending --session <id>     # outstanding deliveries and delivery gaps
npx ssw remove <watch> --session <id>
npx ssw service install            # run the daemon at login instead of on demand
npx ssw service status             # whether the login service is installed and active
npx ssw service uninstall          # remove it; the daemon runs on demand again
npx ssw restart                    # drain and restart the daemon; watches are kept
npx ssw stop                       # drain and stop the daemon
npx ssw accounts set github.com/octo octocat  # gh account for an owner when several are logged in
npx ssw sources                    # GitHub and installed plugins; enable|disable <id>
npx ssw connections                # one row per source and account: auth, budget, watches
npx ssw connections authorize <id> # sign a connection in; prints the steps and waits
npx ssw disable                    # new sessions start without the watcher
npx ssw enable                     # turn it back on
```

A shared repository can bundle the extension under `.github/extensions/` with
`ssw.config.json` containing `{"activation": "opt-in"}` next to it; the
watcher then stays off for each user until they run `ssw enable`.

Changes made with `ssw` act with your authority and ask for confirmation on a
terminal; a watch you remove cannot be re-added by the agent.

When a newer status is confirmed, an older pending status is superseded and
shown under the watch's status history. History follows the existing retention
policy: packetless events are removed after seven days from creation; closed
packets with confirmed delivery are eligible for removal seven days after
closure. Uncertain or failed delivery is shown separately from work awaiting
delivery. The watcher does not track model follow-up or ask users to resolve
notifications. A message already delivered cannot be recalled.

### Stopping and restarting

By default the daemon runs on demand: the Copilot extension, the OpenCode
plugin (and so OpenChamber) and `ssw` start it when they need it, and it
exits after 10 minutes without watches or clients. `ssw service install`
makes it a login service instead, which launchd or systemd keeps running.

`ssw restart` lets reads and deliveries in progress finish, then restarts
the daemon; watches and pending updates are kept. `ssw stop` drains and ends
it; a connected session starts it again when it needs it. A login service
is restarted by macOS (or by systemd with `Restart=always`), so `ssw stop`
refuses there: end it for good with `ssw service uninstall`, which returns to
on-demand starts. `ssw service status` shows whether the service is
installed and active, and `ssw doctor` reports it too.

To keep the daemon from working rather than stopping it: `ssw disable`
stops new Copilot sessions from using the watcher, and `ssw sources disable
<id>` stops reading one source while keeping its watches. See
[Stopping and restarting](docs/ipc-v1.md#stopping-and-restarting) for the
behavior per host.

### Local sandboxing

The watcher respects Copilot's sandbox policy. If the extension or daemon is
restricted, its state and runtime directories need read/write access, the
canvas needs loopback access, and GitHub collection needs network and `gh`
credential access. The state directory is listed under [Timing settings](#timing-settings);
on Linux, the runtime socket may instead be under
`$XDG_RUNTIME_DIR/session-source-watcher`. A denied operation is reported as
an error; the watcher does not disable or bypass sandbox restrictions.
Configure access in the Copilot app's repository sandbox settings or the
CLI's sandbox settings. Enterprise policies may restrict changes. See
[GitHub's sandbox settings guide](https://docs.github.com/copilot/how-tos/cloud-and-local-sandboxes/configuring-local-sandbox-settings).

## Development

```sh
npm ci
npm run typecheck
npm test               # unit and daemon integration tests
npm run test:e2e       # packaged Copilot extension against a stub SDK
```

[CONTRIBUTING](CONTRIBUTING.md#development) describes the builds, the test
layers, the live Copilot checks and the development overrides.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Do not submit credentials, private source
content or real session data in issues, fixtures, logs or examples.

## License

[Apache License 2.0](LICENSE).
