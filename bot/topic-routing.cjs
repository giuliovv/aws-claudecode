'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');
const context = new AsyncLocalStorage();
const PROJECTS = {
  general: '/home/ubuntu/giuliowd',
  robots: '/home/ubuntu/cloud_slam',
  houseswipe: '/home/ubuntu/houseswipe-private',
  murder: '/home/ubuntu/ny-murder-mystery',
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
  if (n.includes('murder')) return 'murder';
  if (n.includes('houseswipe')) return 'houseswipe';
  if (n.includes('robot') || n.includes('cloudslam')) return 'robots';
  if (n.includes('general')) return 'general';
  return null;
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
module.exports = { context, PROJECTS, scopeKey, allowed, projectFromName, Queues };
