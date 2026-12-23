'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');
const context = new AsyncLocalStorage();
const PROJECTS = {
  general: '/home/ubuntu/giuliowd',
  management: '/home/ubuntu/giuliowd',
  robots: '/home/ubuntu/cloud_slam',
  houseswipe: '/home/ubuntu/houseswipe-private',
  murder: '/home/ubuntu/ny-murder-mystery',
  ski: '/home/ubuntu/ski-mcp',
};
function scopeKey(chatId, threadId) {
  return threadId ? `${chatId}:${threadId}` : String(chatId);
}
function allowed(message, ownerId) {
  if (!ownerId) return false;
  return String(message.from?.id) === String(ownerId) && !message.from?.is_bot;
}
function projectFromName(name = '') {
  const n = name.toLowerCase().replace(/[^a-z]/g, '');
  if (n === 'skimcp' || n === 'ski') return 'ski';
  if (n.includes('murder')) return 'murder';
  if (n.includes('houseswipe')) return 'houseswipe';
  if (n.includes('robot') || n.includes('cloudslam')) return 'robots';
  if (n.includes('management') || n.includes('serveradmin')) return 'management';
  if (n.includes('general')) return 'general';
  return null;
}
function acceptsBotMessage(message, username, requireAddress = false) {
  if (message.chat?.type === 'private') return true;
  if (message.forum_topic_created || message.forum_topic_edited) return true;
  const text = message.text || '';
  const command = text.match(/^\/\w+@(\w+)/);
  if (command) return command[1].toLowerCase() === username.toLowerCase();
  const mentions = [...text.matchAll(/@(giuliowd_bot|chatgiuliowd_bot)\b/gi)].map(x => x[1].toLowerCase());
  if (mentions.length) return mentions.includes(username.toLowerCase());
  const replied = message.reply_to_message?.from;
  if (replied?.is_bot) return replied.username?.toLowerCase() === username.toLowerCase();
  return !requireAddress;
}
function lockedCommand(binary, args, directory) {
  const fs = require('node:fs');
  const crypto = require('node:crypto');
  const root = '/home/ubuntu/.agent-project-locks';
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const name = crypto.createHash('sha256').update(directory).digest('hex');
  return ['flock', ['--exclusive', '--no-fork', `${root}/${name}.lock`, binary, ...args]];
}
class Queues {
  constructor() { this.tails = new Map(); this.counts = new Map(); }
  enqueue(key, action) {
    this.counts.set(key, (this.counts.get(key) || 0) + 1);
    const previous = this.tails.get(key) || Promise.resolve();
    const next = previous.catch(() => {}).then(action);
    this.tails.set(key, next);
    return next.finally(() => {
      const count = this.counts.get(key) - 1;
      if (count) this.counts.set(key, count); else this.counts.delete(key);
      if (this.tails.get(key) === next) this.tails.delete(key);
    });
  }
}
module.exports = { context, PROJECTS, scopeKey, allowed, projectFromName, acceptsBotMessage, lockedCommand, Queues };
