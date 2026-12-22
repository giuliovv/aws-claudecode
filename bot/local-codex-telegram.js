#!/usr/bin/env node
require("node:dns").setDefaultResultOrder("ipv4first");
const fs = require('fs');
const { spawn } = require('child_process');
const { context, PROJECTS, scopeKey, allowed, projectFromName, acceptsBotMessage, lockedCommand, Queues } = require('/home/ubuntu/aws-claudecode/bot/topic-routing.cjs');
const topicQueues = new Queues();
const projectQueues = new Queues();
const activeTasks = new Map();
function stateKey(chatId) { return context.getStore()?.key || String(chatId); }
function workdir(chatId) { return PROJECTS[getChatSession(chatId)?.project] || WORKDIR; }

const TELEGRAM_TOKEN = process.env.CODEX_TELEGRAM_BOT_TOKEN || '';
const MODEL = process.env.CODEX_MODEL || 'gpt-5.3-codex';
const WORKDIR = process.env.CODEX_WORKDIR || '/home/ubuntu/giuliowd';
const ALLOWED_CHAT_ID = process.env.CODEX_ALLOWED_CHAT_ID || '';
// Claude has its own group. Codex must never attach sessions to it.
const EXCLUDED_GROUP_IDS = new Set((process.env.CODEX_EXCLUDED_GROUP_IDS || '-1005857745074').split(','));
const OFFSET_FILE = '/home/ubuntu/.codex-telegram-offset';
const STATE_FILE = '/home/ubuntu/.codex-telegram-state.json';
const MAX_REPLY_CHARS = 3500;
const MAX_PROCESS_OUTPUT = 12000;
const TASK_TIMEOUT_MS = 20 * 60 * 1000;

if (!TELEGRAM_TOKEN) {
  throw new Error('Missing CODEX_TELEGRAM_BOT_TOKEN');
}

const telegramApiBase = `https://api.telegram.org/bot${TELEGRAM_TOKEN}`;



function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function truncate(text, max) {
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

function splitMessage(text) {
  if (!text) {
    return ['Codex completed with no final message.'];
  }

  const chunks = [];
  for (let i = 0; i < text.length; i += MAX_REPLY_CHARS) {
    chunks.push(text.slice(i, i + MAX_REPLY_CHARS));
  }
  return chunks;
}

function loadOffset() {
  try {
    return Number(fs.readFileSync(OFFSET_FILE, 'utf8').trim()) || 0;
  } catch {
    return 0;
  }
}

function saveOffset(offset) {
  fs.writeFileSync(OFFSET_FILE, String(offset));
}

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return { chats: {} };
  }
}

function saveState(state) {
  fs.writeFileSync(STATE_FILE + '.tmp', JSON.stringify(state, null, 2), {mode:0o600});
  fs.renameSync(STATE_FILE + '.tmp', STATE_FILE);
}

function getChatSession(chatId) {
  const state = loadState();
  return state.chats[stateKey(chatId)] || null;
}

function setChatSession(chatId, threadId) {
  const state = loadState();
  state.chats[stateKey(chatId)] = { ...state.chats[stateKey(chatId)], threadId, updatedAt: new Date().toISOString() };
  saveState(state);
}

function clearChatSession(chatId) {
  const state = loadState();
  if (state.chats[stateKey(chatId)]) delete state.chats[stateKey(chatId)].threadId;
  saveState(state);
}

async function telegram(method, payload) {
  const timeoutMs = method === 'getUpdates' ? 45000 : 15000;
  // This host has no working IPv6 route to Telegram, and a dropped connection after a long Codex turn used to lose the reply.
  // Sends are retried; getUpdates is retried by the poll loop.
  const attempts = method === 'getUpdates' ? 1 : 6;
  for (let attempt = 1; ; attempt += 1) {
    try {
      const response = await fetch(`${telegramApiBase}/${method}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!response.ok) {
        throw new Error(`Telegram API HTTP ${response.status}`);
      }

      const data = await response.json();
      if (!data.ok) {
        throw new Error(`Telegram API error: ${data.description || 'unknown error'}`);
      }

      return data.result;
    } catch (error) {
      const permanent = /Telegram API (HTTP 4\d\d|error)/.test(String(error.message)) && !/HTTP 429/.test(String(error.message));
      if (attempt >= attempts || permanent) throw error;
      console.error(new Date().toISOString(), `Telegram ${method} failed (attempt ${attempt}/${attempts}), retrying:`, error.cause?.code || error.message);
      await delay(Math.min(2000 * attempt, 10000));
    }
  }
}

async function sendMessage(chatId, text, replyToMessageId) {
  const chunks = splitMessage(text);
  for (const chunk of chunks) {
    await telegram('sendMessage', {
      chat_id: chatId,
      message_thread_id: context.getStore()?.threadId,
      text: chunk,
      reply_to_message_id: replyToMessageId,
      allow_sending_without_reply: true,
      disable_web_page_preview: true,
    });
  }
}

function runCodex(chatId, prompt) {
  if (getChatSession(chatId)?.project === 'management') prompt = 'Management topic: EC2 operations, agent bridges, monitoring and server maintenance. Keep project development in its project topic.\n\n' + prompt;
  return new Promise((resolve) => {
    const session = getChatSession(chatId);
    const args = session && session.threadId
      ? [
        'exec',
        'resume',
        session.threadId,
        prompt,
        '--skip-git-repo-check',
        '--dangerously-bypass-approvals-and-sandbox',
        '-m',
        MODEL,
        '--json',
      ]
      : [
        'exec',
        '--skip-git-repo-check',
        '--dangerously-bypass-approvals-and-sandbox',
        '-C',
        workdir(chatId),
        '-m',
        MODEL,
        '--json',
        prompt,
      ];

    const [binary, lockedArgs] = lockedCommand('codex', args, workdir(chatId));
    const child = spawn(binary, lockedArgs, {
      cwd: workdir(chatId),
      env: {
        ...process.env,
        HOME: '/home/ubuntu',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let threadId = session && session.threadId ? session.threadId : null;
    let lastMessage = '';
    let lineBuffer = '';

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, TASK_TIMEOUT_MS);

    child.stdout.on('data', (chunk) => {
      const text = chunk.toString();
      stdout = truncate(stdout + text, MAX_PROCESS_OUTPUT);
      lineBuffer += text;

      const lines = lineBuffer.split('\n');
      lineBuffer = lines.pop() || '';

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) {
          continue;
        }

        try {
          const event = JSON.parse(trimmed);
          if (event.type === 'thread.started' && event.thread_id) {
            threadId = event.thread_id;
          }
          if (event.type === 'item.completed' && event.item && event.item.type === 'agent_message' && event.item.text) {
            lastMessage = event.item.text.trim();
          }
        } catch {
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      stderr = truncate(stderr + chunk.toString(), MAX_PROCESS_OUTPUT);
    });

    child.on('close', (code, signal) => {
      clearTimeout(timer);

      if (lineBuffer.trim()) {
        try {
          const event = JSON.parse(lineBuffer.trim());
          if (event.type === 'thread.started' && event.thread_id) {
            threadId = event.thread_id;
          }
          if (event.type === 'item.completed' && event.item && event.item.type === 'agent_message' && event.item.text) {
            lastMessage = event.item.text.trim();
          }
        } catch {
        }
      }

      if (code === 0 && threadId) {
        setChatSession(chatId, threadId);
      }

      resolve({
        code,
        signal,
        timedOut,
        stdout,
        stderr,
        lastMessage,
        threadId,
      });
    });

    child.on('error', (error) => {
      clearTimeout(timer);
      resolve({
        code: null,
        signal: null,
        timedOut: false,
        stdout,
        stderr: truncate(`${stderr}\n${error.message}`, MAX_PROCESS_OUTPUT),
        lastMessage: '',
        threadId,
      });
    });
  });
}

async function handleMessage(message) {
  const chatId = message.chat && message.chat.id;
  if (!chatId || EXCLUDED_GROUP_IDS.has(String(chatId)) || !allowed(message, ALLOWED_CHAT_ID) || !acceptsBotMessage(message, 'chatgiuliowd_bot')) {
    return;
  }

  const text = (message.text || '').trim().replace(/^(\/\w+)@\w+/, '$1').replace(/@chatgiuliowd_bot\b/gi, '').trim();
  const topicName = message.forum_topic_created?.name || message.forum_topic_edited?.name;
  if (topicName) {
    const state = loadState();
    const current = state.chats[stateKey(chatId)] || {};
    const project = projectFromName(topicName);
    state.chats[stateKey(chatId)] = { ...current, topicName, ...(!current.threadId && project ? {project} : {}) };
    saveState(state);
    return;
  }
  if (text === '/project' || text.startsWith('/project ')) {
    const project = text.slice(8).trim().toLowerCase();
    if (!PROJECTS[project]) {
      await sendMessage(chatId, 'Choose: robots, houseswipe, murder, management, general. Example: /project@chatgiuliowd_bot management', message.message_id);
      return;
    }
    const state = loadState(); const current = state.chats[stateKey(chatId)] || {};
    if (current.threadId && current.project !== project) {
      await sendMessage(chatId, 'Use /reset@chatgiuliowd_bot before changing this topic project.', message.message_id);
      return;
    }
    state.chats[stateKey(chatId)] = { ...current, project }; saveState(state);
    await sendMessage(chatId, `Codex topic connected to ${project}. Send messages normally in this topic.`, message.message_id);
    return;
  }
  if (message.chat.type !== 'private' && !getChatSession(chatId)?.project && !text.startsWith('/')) {
    await sendMessage(chatId, 'Connect this topic with /project@chatgiuliowd_bot first.', message.message_id);
    return;
  }
  if (!text) {
    await sendMessage(chatId, 'Send a text prompt for Codex.', message.message_id);
    return;
  }

  if (text === '/start' || text === '/help') {
    await sendMessage(chatId, `Send any prompt and I will keep a separate Codex session per topic in ${workdir(chatId)} using model ${MODEL}. Use /reset to clear context.`, message.message_id);
    return;
  }

  if (text === '/status') {
    const status = activeTasks.has(stateKey(chatId)) ? 'busy' : 'idle';
    const session = getChatSession(chatId);
    await sendMessage(chatId, `Codex bot is ${status}.\nworkdir: ${workdir(chatId)}\nmodel: ${MODEL}\nthread: ${session && session.threadId ? session.threadId : 'none'}`, message.message_id);
    return;
  }

  if (text === '/reset') {
    clearChatSession(chatId);
    await sendMessage(chatId, 'Cleared Codex context for this chat.', message.message_id);
    return;
  }

  activeTasks.set(stateKey(chatId), true);

  try {
    const result = await projectQueues.enqueue(workdir(chatId), () => runCodex(chatId, text));

    if (result.code === 0) {
      await sendMessage(chatId, result.lastMessage || 'Codex completed with no final message.', message.message_id);
      return;
    }

    const failure = [
      result.timedOut ? 'Codex timed out after 20 minutes.' : `Codex failed (exit ${result.code ?? result.signal ?? 'unknown'}).`,
      result.lastMessage,
      result.stderr,
      result.stdout,
    ].filter(Boolean).join('\n\n');

    await sendMessage(chatId, truncate(failure, MAX_PROCESS_OUTPUT), message.message_id);
  } finally {
    activeTasks.delete(stateKey(chatId));
  }
}

async function poll() {
  let offset = loadOffset();

  while (true) {
    try {
      const updates = await telegram('getUpdates', {
        offset,
        timeout: 30,
        allowed_updates: ['message'],
      });

      for (const update of updates) {
        offset = update.update_id + 1;
        saveOffset(offset);
        const message = update.message;
        if (message && !EXCLUDED_GROUP_IDS.has(String(message.chat.id)) && allowed(message, ALLOWED_CHAT_ID) && acceptsBotMessage(message, 'chatgiuliowd_bot')) {
          const key = scopeKey(message.chat.id, message.message_thread_id);
          context.run({key, threadId:message.message_thread_id}, () => {
            topicQueues.enqueue(key, () => handleMessage(message)).catch(error => console.error('Codex topic failed:',error.message));
          });
        }
      }
    } catch (error) {
      console.error(new Date().toISOString(), error);
      await delay(5000);
    }
  }
}

poll().catch((error) => {
  console.error(error);
  process.exit(1);
});
