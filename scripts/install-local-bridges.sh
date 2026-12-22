#!/usr/bin/env bash
# Install versioned bridge files; never replace credentials or conversation state.
set -euo pipefail
repo="$(cd "$(dirname "$0")/.." && pwd)"
if [[ "$repo" != /home/ubuntu/aws-claudecode ]]; then
  echo 'Clone this repo to /home/ubuntu/aws-claudecode first.' >&2
  exit 1
fi
for source in bot/local-codex-telegram.js bot/local-claude-telegram.js bot/topic-routing.cjs bot/oncall.cjs scripts/start-claude-channels.sh scripts/watchdog-claude.sh systemd/codex-telegram.service systemd/claude-channels.service; do
  test -f "$repo/$source"
done
node --check "$repo/bot/local-codex-telegram.js"
node --check "$repo/bot/local-claude-telegram.js"
if [[ "${1:-}" == --check ]]; then
  echo 'Bridge source and service templates are ready.'
  exit 0
fi
if [[ "$(id -u)" != 0 ]]; then
  echo 'Run with sudo, or use --check for read-only verification.' >&2
  exit 1
fi
install -o ubuntu -g ubuntu -m 755 "$repo/bot/local-codex-telegram.js" /home/ubuntu/codex-telegram-bot.js
install -o ubuntu -g ubuntu -m 755 "$repo/scripts/start-claude-channels.sh" /home/ubuntu/start-claude-channels.sh
install -o ubuntu -g ubuntu -m 755 "$repo/scripts/watchdog-claude.sh" /home/ubuntu/watchdog-claude.sh
install -m 644 "$repo/systemd/codex-telegram.service" /etc/systemd/system/codex-telegram.service
install -m 644 "$repo/systemd/claude-channels.service" /etc/systemd/system/claude-channels.service
systemctl daemon-reload
systemctl enable codex-telegram.service claude-channels.service
printf '%s\n' 'Installed. Restore /etc/ai-bots.env, CLI logins, project repos and session backups before starting either service.'
