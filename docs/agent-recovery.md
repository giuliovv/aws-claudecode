# EC2 agent recovery: source of truth and remaining gaps

Infrastructure source: [giuliovv/giuliowd](https://github.com/giuliovv/giuliowd),
`infra/lib/claude-server-stack.ts`, stack **ClaudeServer**, us-east-1.
Its live stack was confirmed UPDATE_COMPLETE on 2026-12-22.
The infrastructure repo is separate from the `/home/ubuntu/giuliowd` runtime
workspace, which is not itself a Git checkout on the current host.

Bridge source: [giuliovv/aws-claudecode](https://github.com/giuliovv/aws-claudecode),
this repository. Its root CDK stack **ClaudeCodeStack** defines an older Fargate
service; deploying that stack does not recreate the current EC2 host.

## What Git restores

- Claude and Codex bridge code, topic/session routing, local queues and common
  project locks.
- systemd units, Claude launcher and watchdog templates.
- House Swipe on-call bridge endpoint and its tests. The hourly watcher itself
  lives in `giuliovv/housefinder`, `ops/housefinder_watch.py`, also mirrored in
  `giuliovv/houseswipe-private`, `housefinder/ops/housefinder_watch.py`.

Both agent bots use separate Telegram groups. Each group has Robots, House Swipe,
Murder Mystery, and Management topics; General is optional. Set each topic with
`/project robots`, `/project houseswipe`, `/project murder`, `/project management`
or `/project general`. This reestablishes routing but starts fresh conversations
unless the saved state and transcripts below have been restored.

Both infrastructure and bridge repositories are public. Do not put bot tokens,
account credentials, private conversations, or recovery archives in either repo.

## What must be restored separately

- `/etc/ai-bots.env`: tokens, owner IDs and runtime model/environment settings.
- `~/.claude-telegram-state.json` and `~/.codex-telegram-state.json`: topic/project
  bindings and conversation IDs; also the corresponding `*-telegram-offset` files.
- `~/.claude/projects/`: conversation transcripts and associated session folders;
  `~/.codex/`: sessions, history, local metadata and configuration needed to resume
  Codex conversations. Treat both directories as private. Restore the complete
  directories rather than only the JSON session IDs.
- CLI account credentials, or log in again on the replacement host.
- Project checkouts, unpushed changes, agent instructions and installed skills.
- `~/.housefinder-watch-state.json`, `~/.claude-oncall-receipts.json`, and the
  hourly watcher installation/cron job. Restoring their state avoids duplicate
  incident notifications. Runtime Unix sockets and project lock files are
  recreated automatically and should not be restored.

These private files currently require an off-instance backup. Merely copying them
into another directory on the same EC2 does not protect against host/disk loss.
No new off-instance backup service has been provisioned by this change.

## Restore sequence

1. Use the [guided deployment script](https://github.com/giuliovv/giuliowd/blob/main/scripts/deploy-agents.py)
   from the infrastructure repo: `python3 scripts/deploy-agents.py`. It prompts for
   configuration, saves/reuses Parameter Store SecureString, and shows a CDK diff
   before deployment. It defaults to a fresh `AgentsServer` stack and opts into
   modern bootstrap; existing `ClaudeServer` definitions without those contexts
   retain legacy bootstrap. Do not deploy **ClaudeCodeStack** as a substitute.
2. Install Node, Git, Python, AWS CLI, `flock`, and the Claude/Codex CLIs. Restore
   access to private repositories. Clone this repo to `/home/ubuntu/aws-claudecode`.
3. Clone the project repositories to the paths in `bot/topic-routing.cjs`.
   Restore private environment, session directories, mapping/offset files and
   watcher state. Keep both Telegram services stopped during restoration. Never
   run an old and replacement host polling the same bot simultaneously.
4. Run `scripts/install-local-bridges.sh --check`, then
   `sudo scripts/install-local-bridges.sh`. The installer preserves credentials
   and state and does not start the bots.
5. Run `node --test bot/topic-routing.test.cjs bot/oncall.test.cjs bot/codex-topics.test.cjs`.
6. Confirm CLI authentication. If offsets were not restored, explicitly discard
   old Telegram updates before starting the bots to avoid replaying old commands.
7. Start `codex-telegram` and `claude-channels`; verify `/status` in each topic.
   Check the House Swipe topic is configured exactly once in Claude's state.
8. Restore the hourly cron job (minute 7) using the current watcher script and
   verify a delivery-only on-call test before enabling incident investigations.

## Remaining infrastructure work

The infrastructure deployment wizard now installs pinned bridge files and reads
runtime secrets from Parameter Store on a fresh host. Private session backups and
automatic restoration remain separate work: add an encrypted off-instance backup,
a scheduled policy, and an isolated restore test with Telegram polling disabled.
The wizard has been checked without launching a new EC2. No replacement, IAM
change, Parameter Store write, or backup resource was deployed during development.
