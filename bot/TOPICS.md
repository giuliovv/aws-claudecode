# Local Claude Telegram topics

The local bridge uses a separate saved session for each Telegram chat and topic.
Existing private-chat session keys are unchanged. Only the configured owner's
messages are accepted, including in groups. Account login remains private-chat only.

In each existing topic, send its setup command once:

- Valid Robots: `/project robots` (`/home/ubuntu/cloud_slam`)
- House Swipe: `/project houseswipe` (`/home/ubuntu/houseswipe-private`)
- Murder Mystery: `/project murder` (`/home/ubuntu/ny-murder-mystery`)
- General: `/project general` (`/home/ubuntu/giuliowd`)

Make the bot a group admin if Telegram group privacy mode is enabled so it can
receive ordinary prompts. Commands may include the bot username.
New topic creation events can select a project from the topic name automatically;
existing topics need the setup command because Telegram does not replay their names.

Messages are serialized per topic, and Claude tasks are serialized per project
working directory. Different projects can run concurrently. `/reset` affects only
the current topic's conversation and retains its project and model settings.
These are separate conversations sharing one Unix account, not filesystem sandboxes.
General tasks must avoid editing a project that is active in another topic.

Check: `node --test bot/topic-routing.test.cjs`.
Service: `claude-channels.service`.

## House Swipe on-call

The hourly watcher at `/home/ubuntu/london-rentals/ops/housefinder_watch.py`
submits `POST /oncall` over `/home/ubuntu/.claude-oncall.sock` (owner-only mode
0600). The bridge requires exactly one configured House Swipe topic and uses its
session, topic queue, project queue and Telegram thread. No fallback to the private
conversation occurs. The watcher leaves alerts pending if delivery fails.
Delivery IDs are recorded after sending to suppress repeat notifications on retry.
`testOnly: true` sends a labelled notification without invoking Claude.
Tests: `node --test bot/topic-routing.test.cjs bot/oncall.test.cjs`.

## Codex and Management

Management is a separate topic with project `management` for EC2 maintenance,
bridges and monitoring. It has independent conversations for each assistant.
`general` remains available. Existing private conversations are retained.

Codex source: `bot/local-codex-telegram.js`, installed at
`/home/ubuntu/codex-telegram-bot.js`, service `codex-telegram.service`.
Codex uses `/home/ubuntu/.codex-telegram-state.json`; Claude uses its own state.
Both use chat-plus-topic keys and keep project selection across `/reset`.

Use separate Telegram groups: one containing only Claude, one containing only
Codex. Each group has its own project topics and Management topic. Codex ignores
Claude's group (`CODEX_EXCLUDED_GROUP_IDS`, default `-1005857745074`). No Codex
session mappings are retained for that group.

In Codex's group, send ordinary messages without mentions. Topic creation events
can select projects by name. For existing topics use `/project robots`,
`/project houseswipe`, `/project murder`, `/project management` or `/project general`.
Make Codex a group admin so it can receive ordinary prompts. Both bots accept
only the configured owner's messages. Each assistant keeps its own session store.

Both bridges execute agents under a common `flock --exclusive --no-fork` lock
keyed by project directory, preventing simultaneous runs on that directory across
bots and on-call. Separate project directories can run concurrently. These locks
coordinate bridge-launched agents; manually started processes must coordinate too.

All bridge checks:
`node --test bot/topic-routing.test.cjs bot/oncall.test.cjs bot/codex-topics.test.cjs`

Ski MCP is a Claude project topic: `/project ski`, working directory
`/home/ubuntu/ski-mcp`. It uses a fresh independent conversation; creating the
folder/topic does not start development or provision any project services.
