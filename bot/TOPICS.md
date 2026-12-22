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
