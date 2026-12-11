# OpenCode and OpenChamber

The OpenCode v2 server plugin delivers source updates to the watched session's
inbox. OpenChamber packages the same plugin and adds a Watches panel; standalone
OpenCode uses the same transcript and watcher daemon without the panel. An update
starts a turn when the session is idle, like a finished background command. While
the agent works, an immediate update steers the running turn and other updates
wait until it finishes. Passive updates never reach the session.

## Install

Use OpenCode **2.4.4** or later, Node.js **22.13** or later on the server's
`PATH`, and OpenChamber **2.8.2** or later for the panel. The OpenCode server and
the watcher daemon must run under the same OS user on the same machine. The
daemon uses that machine's GitHub CLI credentials and any installed source
plugins. OpenChamber integration accounts aren't used for collection.

1. **Updates offered in OpenChamber:** in **Settings → Extensions**, add the Git URL
   `https://github.com/cschneider/session-source-watcher.git#release` and approve the OpenCode plugin and
   panel service. `release` carries the built extension of the latest stable release in `harness/`, and
   OpenChamber offers each release as an update; add `#next` to the URL to get release candidates
   as well. An install from the former `#openchamber` or `#openchamber-next` branch gets no more
   updates; remove it and add this URL. A ZIP install is not updated; remove it before adding the Git URL. Watches are
   kept in the local daemon. Or, for a pinned install:
   download `openchamber-extension.zip` and `SHA256SUMS` from a
   [release](https://github.com/cschneider/session-source-watcher/releases).
   Compare `shasum -a 256 openchamber-extension.zip` with the matching line in
   `SHA256SUMS`. The archive contains both installation options.
2. **OpenChamber-managed OpenCode:** Add the ZIP or its downloaded folder in
   **Settings → Extensions**. Approve the OpenCode plugin and panel service.
   The panel uses OpenChamber's read-only OpenCode service grant to verify the
   current session; it does not read conversation content.
3. **Standalone or externally managed OpenCode:** Extract the ZIP and add the
   absolute path of its `plugin` directory to `plugins` in the OpenCode server's
   `opencode.json(c)`. Keep the bundled `ssw.mjs` next to `index.js`. For an
   external server, install the plugin on that server; don't also load a second
   copy into the same OpenCode configuration.

The adapter connects to the existing watcher daemon and starts the bundled
daemon when it needs one. When the running daemon is from an older release, the
adapter stops it once and starts its own, so an update takes effect without a
manual restart; a newer daemon, such as one started by a newer Copilot extension, is
kept. Watches survive the restart. The Watches panel updates as soon as a read is
committed. Disconnecting the client or closing the panel does not close watches.
OpenCode must have loaded the plugin in a configured location before it can
deliver a packet; the daemon retains updates while the adapter is disconnected.
OpenChamber isolated spaces do not automatically load the host plugin.

To opt out, disable the OpenChamber extension or remove the standalone plugin
entry. `ssw disable` also blocks new admission on the same watcher state
directory. These actions preserve watches. Pause or remove individual watches
to stop their collection.

## Watch a source

Start the chat with a supported source link or explicitly ask the agent to watch
a pull request, issue, branch, or URL supported by an installed source plugin.
The OpenCode plugin gives the agent the same enrollment rules as Copilot: watch
supported links the user supplies in the first message and sources the agent is
waiting on, unless the user opts out. Links found in source evidence do not enroll
watches. `watch_add` establishes a quiet baseline; only later changes are
delivered. `watch_list` shows status and coverage, and
`watch_pending` shows outstanding updates or gaps. In OpenChamber, the **Watches**
panel uses the same layout and controls as the Copilot Watches panel. It shows
the latest update, a link to the evidence, and the opening message for a watched
thread when available. Expand a row for coverage, selected changes, and
outstanding deliveries. The refresh icon requests a source check; the panel
follows the result while open. Row icons can wake a sleeping watch, retry a
blocked GitHub watch, pause, resume or remove a watch. Use **Remove all** next
to **Done** to clear finished watches. **Undo** is available just after removal.
Removal leaves a user tombstone which the agent cannot recreate. A link
attached to a session is not a subscription.

Use one wait mechanism per source. OpenChamber's built-in PR wait wakes a
session once; a watcher subscription is ongoing and starts a turn for each
update.

## Watcher page

The extension adds a full-screen **Watcher** page (sidebar menu → Watcher), laid out like
OpenChamber's MCP list. The header shows a green dot while the daemon answers, its release, uptime, connected IPC
clients, how it is supervised, badges for connections that need sign-in and overdue collectors,
and its totals (live watches with the active ones, agent sessions with watches, collectors,
overdue collectors, pending deliveries, sign-in problems). Its buttons are **Check all now**,
**Update plugins** (`plugins.sync`, with each plugin's result shown in place), **Prune
finished…** (a dry-run preview, then removal of exactly the previewed watches), **Restart…** (with
confirmation) and a read-only **Settings** view of the effective settings. The page offers no
Stop. Below it, every source (built-in or plugin)
is a row with its version, state, an enable switch and its connections; expanding it lists each
connection (one per server and account) with its sign-in state, the problem and its fix, the call
budget and collector counts per source type. **Authorize** starts the source's sign-in in place:
it shows the device code, browser link or command to run, and can be cancelled. The page updates
when a connection's sign-in state changes and rereads the totals every 15 seconds.

The page is a `contributes.page`, not a rail panel or a Settings card: it covers the whole
watcher rather than one chat, and needs room for the expandable list. Its actions go through the
extension's service to the daemon as a `ui` client. Only the page reaches these routes; the
agent's tools in the OpenCode plugin cannot restart the daemon, update plugins, prune, enable or
disable sources, or sign accounts in.

`node scripts/watcher-page-screenshot.mjs <dir> --redact` renders the page against the daemon
that `SSW_STATE_DIR` names; point it at a copy of your state, not the live directory.

## Delivery and recovery

- The authenticated [watcher IPC](../ipc-v1.md) binds the persistent OpenCode
  installation ID and the native session ID. Worktree moves and multiple
  clients do not change the binding, and forks do not inherit watches.
- The plugin records admission intent, then submits a synthetic inbox item
  under a deterministic message ID. It confirms consumption from the exact
  inbox delivery event or by finding the same synthetic message in OpenCode's
  session context. The agent does not acknowledge the update.
- Restarting OpenCode keeps an admitted item in its inbox. If the adapter
  cannot prove an uncertain admission, it reports an unconfirmed delivery and
  does not send another item. A cancellation observed by the adapter closes
  delivery as a gap without requeueing the update.
- Archived sessions suspend watches when the adapter observes their state.
  The adapter rechecks the target immediately before admitting a packet;
  unarchiving restores the binding. Source excerpts are evidence and do not
  authorize actions.

`npm run test:opencode` builds the package and exercises it with a real local
OpenCode server in a disposable state directory and synthetic provider data.
Use `SSW_OPENCODE_PACKAGE=/path/to/unpacked-release` with
`node test/live/opencode.mjs` to smoke-test the published artifact.
