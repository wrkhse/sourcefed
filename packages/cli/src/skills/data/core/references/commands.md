# Sourcefed command reference

## CLI

```text
sourcefed daemon [--port 18787]       Run the shared daemon (rpc, events, webhooks)
sourcefed comment issue --repo OWNER/NAME --issue-number N --body TEXT
                                      Post a GitHub issue comment through the daemon
sourcefed mcp --stdio                       Serve MCP over stdio
sourcefed mcp --http [--port 18788]          Serve MCP over HTTP at /mcp
sourcefed monitor create [options]          Create a monitor via a running daemon
sourcefed monitor list [--target-kind KIND] [--target-id ID]
sourcefed monitor status --id ID [--target-kind KIND] [--target-id ID]
sourcefed monitor stop --id ID [--target-kind KIND] [--target-id ID]
sourcefed monitor start --id ID [--target-kind KIND] [--target-id ID]
sourcefed monitor remove --id ID --yes [--target-kind KIND] [--target-id ID]
sourcefed monitor events [--target-kind KIND] [--target-id ID]
sourcefed monitor follow [--json] [--target-kind KIND] [--target-id ID]
sourcefed monitor ack --event-id ID [--event-id ID...] [--target-kind KIND] [--target-id ID]
sourcefed monitor sources
sourcefed skills [list]                     List bundled skills
sourcefed skills get <name> [--full]        Output skill content (--full adds references)
sourcefed skills get --all                  Output every skill
sourcefed skills path [name]                Print skill directory path
```

### monitor create options

```text
--name NAME           Human-readable monitor name (defaults to the source type)
--source-type TYPE    jira | jira-query | github | github-issues | slack | slack-mentions | email | schedule | timer
--issue-key KEY       Jira issue key (jira)
--jql QUERY           A bounded JQL query (jira-query)
--repo OWNER/NAME     GitHub repository (github)
--pr-number N         GitHub PR number (github)
--labels A,B          Labels an issue must all carry (github-issues)
--assignee LOGIN      Only issues assigned to LOGIN (github-issues)
--author LOGIN        Only issues opened by LOGIN (github-issues)
--query TERMS         Extra GitHub search terms; uses the search API (github-issues)
--include-existing    Send item.matched for every issue already matching (github-issues, jira-query)
--channel-id ID       Slack channel or DM ID; a D… ID alone monitors the whole DM
--thread-ts TS        Slack parent message timestamp; omit for a whole-DM monitor
--thread-url URL      Slack thread URL (slack)
--mentions U1,U2      Slack user IDs whose mentions trigger (slack-mentions)
--from U1,U2          Only these Slack authors trigger (slack-mentions)
--account ADDRESS     Gmail or Google Workspace inbox to watch (email)
--profile NAME        Ardia profile it is signed in to; default the first (email)
--cron EXPR           A cron expression, e.g. "0 2 * * *" (schedule)
--job NAME            The job's name, carried by each event (schedule, timer)
--in DURATION         Fire once after this long, e.g. 20m, 1h30m, 2d (timer)
--at TIME             Fire once at this time, e.g. 2026-11-19T15:00 (timer)
--every DURATION      Fire each period from now, e.g. 45m (timer)
--timezone ZONE       An IANA time zone; the Mac's own when left out (schedule, timer)
--match REGEX         Only deliver emails matching this case-insensitive regex (email)
--exclude REGEX       Skip emails matching this case-insensitive regex (email)
--poll-interval-sec N Poll interval in seconds (min 15; default 60, schedule and timer 15)
--target-kind KIND    Target kind for ownership scoping (default: cli)
--target-id ID        Target id for ownership scoping (default: hostname)
```

### comment issue options

```text
--repo OWNER/NAME     GitHub repository to comment on
--issue-number N      Positive issue number
--body TEXT           Non-empty comment body (at most 65,536 characters)
```

## Environment

```text
SOURCEFED_DAEMON_URL            Base URL of a shared daemon (default http://127.0.0.1:18787).
                                When unset, adapters auto-spawn one local HTTP daemon.
SOURCEFED_DAEMON_TOKEN          Bearer token required when binding a non-loopback host
SOURCEFED_SLACK_TOKEN           Slack bot/user token for direct Slack Web API polling
SOURCEFED_SLACK_REQUESTS_PER_MINUTE
                                Slack requests a minute shared by the monitors on one token (default 20, max 45)
SOURCEFED_STATE_DIR             State directory (default ~/.local/state/sourcefed)
SOURCEFED_DAEMON_PORT           HTTP daemon port (default 18787)
SOURCEFED_MCP_PORT              MCP HTTP port (default 18788)
SOURCEFED_WEBHOOK_PORT          Optional webhook listener port (default 8788)
SOURCEFED_JIRA_BASE_URL         Jira base URL (default https://<site>.atlassian.net)
SOURCEFED_JIRA_TERMINAL_STATUS  Jira status that auto-removes monitors
GH_TOKEN / GITHUB_TOKEN         GitHub token for direct API polling
SOURCEFED_GITHUB_REQUESTS_PER_MINUTE
                                GitHub REST and GraphQL requests a minute, each, shared by the monitors on one token (default 30, max 75)
SOURCEFED_GITHUB_WEBHOOK_SECRET GitHub webhook secret (enables webhooks)
SOURCEFED_SLACK_SIGNING_SECRET  Slack signing secret (enables webhooks)
SOURCEFED_ARDIA_COMMAND         ardia CLI for email monitors (default ~/.local/bin/ardia)
SOURCEFED_SKILLS_DIR            Override the bundled skills directory
```

## Daemon protocol

The daemon speaks a small JSON protocol over HTTP (`POST /rpc`, `GET /events?target=...`
for SSE). Any harness can talk to it directly:

```json
{ "id": 1, "method": "monitor.create", "params": { ... } }
{ "id": 1, "result": { ... } }
```

```text
data: { "type": "event", "target": { "kind": "...", "id": "..." }, "events": [ ... ] }
```

Methods: `comment.issue`, `monitor.create`, `monitor.list`, `monitor.status`, `monitor.stop`,
`monitor.events`, `monitor.ack`, `monitor.subscribe`, `monitor.unsubscribe`,
`daemon.sourceTypes`.
