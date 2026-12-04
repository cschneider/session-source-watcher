# Jira REST source plugin

Watch Jira Server and Data Center issues in OpenChamber or Copilot using the local session source watcher. The plugin reads issues over Jira REST v2. It reports status changes, selected issue fields, and comment activity without modifying anything in Jira.

## Watch Apache Jira without signing in

You need Node.js 22.13 or later and the `ssw` executable for the watcher daemon used by your app. Keep the watcher and plugin on the same machine and under the same OS user. For a remote OpenChamber instance, run setup on the watcher host.

From a checkout or extracted source archive of `session-source-watcher`, run:

```sh
node plugins/jira/install.mjs
ssw plugin list
```

If the watcher command is outside your `PATH`, set `SSW_BIN` to the absolute path of its executable when running the installer. The default installation handles `https://issues.apache.org/jira`, including its `/jira` deployment path. It reads public issues and comments anonymously; no Jira account or credentials are required. The plugin doesn't use Jira's own **Watch** button and doesn't send Jira notifications.

Give your session an issue URL, for example [SLING-1](https://issues.apache.org/jira/browse/SLING-1), and ask it to watch the link. Look for the issue in the session's Watches panel. Watch an open issue to receive future updates; the first successful read establishes a silent baseline. See the [OpenChamber integration](../../docs/integrations/openchamber.md) for installing its Watches extension and how it delivers on the next turn.

## Add more Jira instances

Save a JSON file outside the source checkout. The file is the **complete list** of profiles to install, so include Apache if you want to keep it. The base URL is the Jira installation root, without `/browse` or `/rest/api/2`. Use HTTPS, including any deployment path. Configure up to ten base URLs.

```json
{
  "instances": [
    {
      "baseUrl": "https://issues.apache.org/jira",
      "auth": { "mode": "anonymous" }
    },
    {
      "baseUrl": "https://jira.example.com/tracker",
      "auth": {
        "mode": "keychain-pat",
        "service": "jira-example-pat",
        "account": "me@example.com"
      }
    }
  ]
}
```

```sh
node plugins/jira/install.mjs ~/jira-instances.json
ssw plugin run jira-rest verify https://jira.example.com/tracker
```

The installer generates a manifest for those URLs and installs or updates `jira-rest` through `ssw`. The watcher verifies the installed files. To change the list, edit your original JSON and rerun the installer. An issue is identified by its base URL and Jira numeric issue ID, so a change in its issue key doesn't start a new watch. Removing an instance leaves its watch history in place; polling reports that the instance is no longer configured. Re-adding the same instance and identity lets those watches resume.

Other plugins can run alongside this one when they claim different origins. The watcher permits one plugin per HTTPS origin, even when two plugins want different paths on that origin. If setup reports a conflict, keep the existing plugin for that origin or remove its claim before installing the new profile. Disabling an installed plugin does not release its claim. Per-path instances *within* this plugin can share an origin.

### Keychain PAT setup and rotation

Use this mode on a Mac where the daemon can access the user's unlocked login Keychain. Create a PAT on your Jira instance and store it as a generic password using Keychain Access or the following command in your terminal. Match the `service` and `account` selectors in your JSON:

```sh
security add-generic-password -s jira-example-pat -a me@example.com -U -w
```

With no value after `-w`, macOS prompts for the token. Never put the PAT in your JSON, a terminal argument, or an environment variable. The plugin looks up only the configured Keychain entry. It uses read-only GET requests to the configured Jira REST endpoints, requires valid TLS, and doesn't follow redirects. Anonymous profiles never look up or send a credential. Jira Cloud tokens and browser sign-in are outside this plugin's scope.

The plugin checks the token against Jira `/myself` when first used, when the token changes, and at least every 15 minutes while polling. An existing watch is bound to the Jira user reported by that endpoint. After replacing a rejected or expired PAT, rerun `ssw plugin run jira-rest verify <base-url>` to retry blocked watches. A new PAT for the same Jira user preserves history; switching user or auth mode requires re-enrollment and a new baseline. Pause or remove the old watch when you switch intentionally. The plugin doesn't fall back to another profile or anonymous reads when authentication fails.

## Watching and troubleshooting

- **Statuses:** `Resolved` keeps a watch active. A status named `Closed` ends it after final collection by default. A watch configured with no completion condition can keep polling closed issues.
- **What changes are reported:** Status, summary, assignee, resolution, labels, priority, due date, and comment additions, edits and confirmed removals. The watcher stores a short comment preview and a link. Its baseline and updates are local; they don't change the Jira issue.
- **Timing:** The default poll interval is five minutes. The daemon shares reads across watches of the same issue and identity and backs off on errors and rate limits. A large comment thread, changing pagination, or a request deadline may leave coverage partial. Partial reads can show comments they saw but cannot confirm removals.
- **Unsupported URL:** Check `ssw plugin list`, the base URL (including its context path), and that the link ends in `/browse/PROJECT-123`. The plugin follows issue links for projects hosted in Jira. If a project tracks new work in GitHub Issues, use the built-in GitHub source for those links.
- **Unavailable issue:** An issue may be private, missing, or hidden from the configured identity. Check the URL with the same access level the daemon uses. The plugin doesn't mark an unavailable issue closed.
- **Credential or network problem:** Run `ssw plugin run jira-rest verify <base-url>` for PAT mode. Check the Keychain selectors and unlock state, TLS trust, and network access on the watcher host. `ssw plugin list` and `ssw doctor` show plugin and sign-in state.

## Verify the source

Run `node --test plugins/jira/jira.test.mjs` for synthetic tests of routing, authentication, rate limiting, and pagination. The watcher repository's `npm test` includes those tests. For a live protocol check, install into a dedicated `SSW_STATE_DIR`, then run `ssw plugin check <installed-plugin-directory> --url https://issues.apache.org/jira/browse/SLING-1`. `ssw plugin list` prints the installed directory. No Jira credential or state from a real session is needed for that check.
