#!/usr/bin/env node
'use strict';
require('node:dns').setDefaultResultOrder('ipv4first');

const fs = require('fs');
const { spawn } = require('child_process');
const { context, PROJECTS, scopeKey, allowed, projectFromName, acceptsBotMessage, lockedCommand, Queues } = require('./topic-routing.cjs');
const topicQueues = new Queues();
const projectQueues = new Queues();

const TELEGRAM_TOKEN = process.env.CLAUDE_TELEGRAM_BOT_TOKEN || process.env.TELEGRAM_BOT_TOKEN || '';
const DEFAULT_MODEL = process.env.CLAUDE_MODEL || 'claude-sonnet-5-5';
const MODEL_ALIASES = {
  fable: 'fable',
  'claude-fable-5': 'claude-fable-5',
  sonnet: 'claude-sonnet-5-5',
  'sonnet-5.5': 'claude-sonnet-5-5',
  'claude-sonnet-5-5': 'claude-sonnet-5-5',
  'sonnet-5': 'claude-sonnet-5',
  'claude-sonnet-5': 'claude-sonnet-5',
  opus: 'opus',
  'claude-opus-5': 'claude-opus-5',
};
const WORKDIR = process.env.CLAUDE_WORKDIR || '/home/ubuntu/giuliowd';
const ALLOWED_CHAT_ID = process.env.CLAUDE_ALLOWED_CHAT_ID || process.env.ADMIN_CHAT_ID || '';
const CLAUDE_BIN = process.env.CLAUDE_BIN || '/home/ubuntu/.local/bin/claude';
const OFFSET_FILE = process.env.CLAUDE_TELEGRAM_OFFSET_FILE || '/home/ubuntu/.claude-telegram-offset';
const STATE_FILE = process.env.CLAUDE_TELEGRAM_STATE_FILE || '/home/ubuntu/.claude-telegram-state.json';
const MAX_REPLY_CHARS = Number(process.env.CLAUDE_TELEGRAM_MAX_REPLY_CHARS || '3500');
const MAX_PROCESS_OUTPUT = Number(process.env.CLAUDE_TELEGRAM_MAX_PROCESS_OUTPUT || '12000');
const TASK_TIMEOUT_MS = Number(process.env.CLAUDE_TASK_TIMEOUT_MS || String(60 * 60 * 1000));
const APPEND_SYSTEM_PROMPT = process.env.CLAUDE_APPEND_SYSTEM_PROMPT || [
  'You are running unattended behind a Telegram bridge.',
  'Return concise final answers suitable for Telegram.',
  'If you need user input, ask for it explicitly in the final answer instead of waiting silently.',
].join(' ');

if (!TELEGRAM_TOKEN) {
  throw new Error('Missing CLAUDE_TELEGRAM_BOT_TOKEN or TELEGRAM_BOT_TOKEN');
}

const telegramApiBase = `https://api.telegram.org/bot${TELEGRAM_TOKEN}`;
const activeTasks = new Map();
function stateKey(chatId) { return context.getStore()?.key || String(chatId); }
function workdir(chatId) { return PROJECTS[getChatState(chatId)?.project] || WORKDIR; }
const pendingLogins = new Map();

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function truncate(text, max) {
  if (!text) return '';
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

function splitMessage(text) {
  const body = text || 'Claude completed with no final message.';
  const chunks = [];
  for (let i = 0; i < body.length; i += MAX_REPLY_CHARS) {
    chunks.push(body.slice(i, i + MAX_REPLY_CHARS));
  }
  return chunks;
}

function loadJson(path, fallback) {
  try {
    return JSON.parse(fs.readFileSync(path, 'utf8'));
  } catch {
    return fallback;
  }
}

function saveJson(path, value) {
  const tmpPath = `${path}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(value, null, 2));
  fs.renameSync(tmpPath, path);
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

function getChatState(chatId) {
  const state = loadJson(STATE_FILE, { chats: {} });
  return state.chats[stateKey(chatId)] || null;
}

function getChatModel(chatId) {
  return getChatState(chatId)?.model || DEFAULT_MODEL;
}

function setChatSession(chatId, sessionId) {
  const state = loadJson(STATE_FILE, { chats: {} });
  const current = state.chats[stateKey(chatId)] || {};
  state.chats[stateKey(chatId)] = {
    ...current,
    sessionId,
    model: current.model || DEFAULT_MODEL,
    updatedAt: new Date().toISOString(),
  };
  saveJson(STATE_FILE, state);
}

function setChatModel(chatId, model) {
  const state = loadJson(STATE_FILE, { chats: {} });
  const current = state.chats[stateKey(chatId)] || {};
  state.chats[stateKey(chatId)] = {
    ...current,
    model,
    updatedAt: new Date().toISOString(),
  };
  saveJson(STATE_FILE, state);
}

function clearChatSession(chatId) {
  const state = loadJson(STATE_FILE, { chats: {} });
  const current = state.chats[stateKey(chatId)] || {};
  state.chats[stateKey(chatId)] = {
    ...current,
    sessionId: undefined,
    updatedAt: new Date().toISOString(),
  };
  saveJson(STATE_FILE, state);
}

async function telegram(method, payload) {
  const timeoutMs = method === 'getUpdates' ? 45000 : 15000;
  // This host has no working IPv6 route to Telegram, and one failed send after a long turn used to lose the reply.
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
  for (const chunk of splitMessage(text)) {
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

async function sendChatAction(chatId, action = 'typing') {
  try {
    await telegram('sendChatAction', { chat_id: chatId, message_thread_id: context.getStore()?.threadId, action });
  } catch {
    // Non-critical progress indicator.
  }
}

function extractResult(stdout) {
  const lines = stdout.split('\n').map((line) => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const event = JSON.parse(lines[i]);
      if (event.type === 'result') {
        return event;
      }
    } catch {
      // Ignore non-JSON lines.
    }
  }
  return null;
}

function extractLoginUrl(text) {
  const match = text.match(/https:\/\/claude\.com\/cai\/oauth\/authorize\?[^\s]+/);
  return match ? match[0] : null;
}

function runCommand(args, options = {}) {
  return new Promise((resolve) => {
    const child = spawn(args[0], args.slice(1), {
      cwd: WORKDIR,
      env: {
        ...process.env,
        HOME: '/home/ubuntu',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      ...options,
    });

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (chunk) => {
      stdout = truncate(stdout + chunk.toString(), MAX_PROCESS_OUTPUT);
    });

    child.stderr.on('data', (chunk) => {
      stderr = truncate(stderr + chunk.toString(), MAX_PROCESS_OUTPUT);
    });

    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }));
    child.on('error', (error) => resolve({ code: null, signal: null, stdout, stderr: `${stderr}\n${error.message}` }));
  });
}

async function getAuthStatus() {
  const result = await runCommand([CLAUDE_BIN, 'auth', 'status']);
  try {
    return JSON.parse(result.stdout);
  } catch {
    return { loggedIn: false, authMethod: 'unknown', raw: truncate(`${result.stdout}\n${result.stderr}`.trim(), 1000) };
  }
}

function clearPendingLogin(chatId) {
  const pending = pendingLogins.get(String(chatId));
  if (pending?.child && !pending.child.killed) {
    pending.child.kill('SIGTERM');
  }
  if (pending?.timer) clearTimeout(pending.timer);
  pendingLogins.delete(String(chatId));
}

async function beginLogin(chatId, replyToMessageId) {
  clearPendingLogin(chatId);

  const child = spawn(CLAUDE_BIN, ['auth', 'login'], {
    cwd: workdir(chatId),
    env: {
      ...process.env,
      HOME: '/home/ubuntu',
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const pending = {
    child,
    output: '',
    sentUrl: false,
    replyToMessageId,
    timer: null,
  };
  pendingLogins.set(String(chatId), pending);

  const onData = async (chunk) => {
    pending.output = truncate(pending.output + chunk.toString(), MAX_PROCESS_OUTPUT);
    const url = extractLoginUrl(pending.output);
    if (url && !pending.sentUrl) {
      pending.sentUrl = true;
      await sendMessage(
        chatId,
        [
          'Claude login started.',
          '',
          'Open this URL, complete auth, then send:',
          '/login <code>',
          '',
          url,
        ].join('\n'),
        replyToMessageId,
      );
    }
  };

  child.stdout.on('data', (chunk) => { onData(chunk).catch((error) => console.error(new Date().toISOString(), error)); });
  child.stderr.on('data', (chunk) => { onData(chunk).catch((error) => console.error(new Date().toISOString(), error)); });

  child.on('close', async (code, signal) => {
    if (pendingLogins.get(String(chatId)) !== pending) return;
    if (pending.timer) clearTimeout(pending.timer);
    pendingLogins.delete(String(chatId));
    if (code === 0) return;

    await sendMessage(
      chatId,
      `Claude login process exited before completion (${code ?? signal ?? 'unknown'}).\n${truncate(pending.output, 2000)}`,
      replyToMessageId,
    );
  });

  child.on('error', async (error) => {
    if (pendingLogins.get(String(chatId)) !== pending) return;
    if (pending.timer) clearTimeout(pending.timer);
    pendingLogins.delete(String(chatId));
    await sendMessage(chatId, `Failed to start Claude login: ${error.message}`, replyToMessageId);
  });

  pending.timer = setTimeout(async () => {
    if (pendingLogins.get(String(chatId)) !== pending) return;
    clearPendingLogin(chatId);
    await sendMessage(chatId, 'Claude login expired. Send /login to generate a fresh link.', replyToMessageId);
  }, 10 * 60 * 1000);

  setTimeout(async () => {
    if (pendingLogins.get(String(chatId)) !== pending || pending.sentUrl) return;
    await sendMessage(
      chatId,
      `Claude login did not produce a URL yet.\n${truncate(pending.output || 'No output.', 2000)}`,
      replyToMessageId,
    );
  }, 15000);
}

async function finishLogin(chatId, code, replyToMessageId) {
  const pending = pendingLogins.get(String(chatId));
  if (!pending?.child || pending.child.killed) {
    await sendMessage(chatId, 'No pending Claude login. Send /login first.', replyToMessageId);
    return;
  }

  pending.child.stdin.write(`${code}\n`);
  pending.child.stdin.end();
  await sendMessage(chatId, 'Submitted Claude login code. Verifying auth...', replyToMessageId);

  const start = Date.now();
  while (pendingLogins.get(String(chatId)) === pending && Date.now() - start < 60000) {
    await delay(1000);
  }

  const status = await getAuthStatus();
  if (status.loggedIn) {
    await sendMessage(
      chatId,
      `Claude login successful.\nauth: ${status.authMethod || 'unknown'}\nExisting Claude context/session was preserved.`,
      replyToMessageId,
    );
    return;
  }

  await sendMessage(
    chatId,
    `Claude auth still not valid.\n${status.raw || JSON.stringify(status)}`,
    replyToMessageId,
  );
}

function runClaude(chatId, prompt) {
  return new Promise((resolve) => {
    const session = getChatState(chatId);
    const model = getChatModel(chatId);
    const startedAt = Date.now();
    console.log(`${new Date().toISOString()} claude_task_started chat=${chatId} model=${model} has_session=${Boolean(session?.sessionId)} timeout_ms=${TASK_TIMEOUT_MS}`);
    const args = [
      '-p',
      '--output-format', 'json',
      '--model', model,
      '--dangerously-skip-permissions',
      '--append-system-prompt', APPEND_SYSTEM_PROMPT + (getChatState(chatId)?.project === 'management' ? ' This is the Management topic for EC2 operations, agent bridges, monitoring and server maintenance. Keep project development in its project topic.' : ''),
    ];

    if (session?.sessionId) {
      args.push('--resume', session.sessionId);
    }

    args.push(prompt);

    const [binary, lockedArgs] = lockedCommand(CLAUDE_BIN, args, workdir(chatId));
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

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGTERM');
    }, TASK_TIMEOUT_MS);

    child.stdout.on('data', (chunk) => {
      stdout = truncate(stdout + chunk.toString(), MAX_PROCESS_OUTPUT);
    });

    child.stderr.on('data', (chunk) => {
      stderr = truncate(stderr + chunk.toString(), MAX_PROCESS_OUTPUT);
    });

    child.on('close', (code, signal) => {
      clearTimeout(timer);
      const durationMs = Date.now() - startedAt;
      const parsed = extractResult(stdout);
      console.log(`${new Date().toISOString()} claude_task_finished chat=${chatId} model=${model} code=${code ?? 'null'} signal=${signal ?? 'null'} timed_out=${timedOut} duration_ms=${durationMs} has_result=${Boolean(parsed)} is_error=${Boolean(parsed?.is_error)}`);
      if (code === 0 && parsed?.session_id) {
        setChatSession(chatId, parsed.session_id);
      }
      resolve({ code, signal, timedOut, stdout, stderr, parsed });
    });

    child.on('error', (error) => {
      clearTimeout(timer);
      const durationMs = Date.now() - startedAt;
      console.error(`${new Date().toISOString()} claude_task_error chat=${chatId} model=${model} duration_ms=${durationMs} error=${error.message}`);
      resolve({
        code: null,
        signal: null,
        timedOut: false,
        stdout,
        stderr: truncate(`${stderr}\n${error.message}`, MAX_PROCESS_OUTPUT),
        parsed: null,
      });
    });
  });
}

async function handleMessage(message) {
  const chatId = message.chat?.id;
  if (!chatId || !allowed(message, ALLOWED_CHAT_ID) || !acceptsBotMessage(message, 'giuliowd_bot')) return;

  const text = (message.text || '').trim().replace(/^(\/\w+)@\w+/, '$1');
  const topicName = message.forum_topic_created?.name || message.forum_topic_edited?.name;
  if (topicName) {
    const state = loadJson(STATE_FILE, { chats: {} });
    const current = state.chats[stateKey(chatId)] || {};
    state.chats[stateKey(chatId)] = { ...current, topicName };
    const project = projectFromName(topicName);
    if (project && !current.sessionId) state.chats[stateKey(chatId)].project = project;
    saveJson(STATE_FILE, state);
    return;
  }
  if (!text) return;
  if (text === '/project' || text.startsWith('/project ')) {
    const project = text.slice(8).trim().toLowerCase();
    if (!PROJECTS[project]) {
      await sendMessage(chatId, 'Choose a project for this topic: /project robots, /project houseswipe, /project murder, /project management, or /project general.', message.message_id);
      return;
    }
    const state = loadJson(STATE_FILE, { chats: {} });
    const current = state.chats[stateKey(chatId)] || {};
    if (current.sessionId && current.project !== project) {
      await sendMessage(chatId, 'This topic already has a conversation. Use /reset before changing its project.', message.message_id);
      return;
    }
    state.chats[stateKey(chatId)] = { ...current, project };
    saveJson(STATE_FILE, state);
    await sendMessage(chatId, `Topic connected to ${project}. It has its own Claude context.`, message.message_id);
    return;
  }
  if (message.chat.type !== 'private' && (text === '/login' || text.startsWith('/login '))) {
    await sendMessage(chatId, 'Use the private bot chat for account login.', message.message_id);
    return;
  }
  if (message.chat.type !== 'private' && !getChatState(chatId)?.project && !text.startsWith('/')) {
    await sendMessage(chatId, 'Connect this topic first: /project robots, /project houseswipe, /project murder, /project management, or /project general.', message.message_id);
    return;
  }
  if (text === '/start' || text === '/help') {
    await sendMessage(
      chatId,
      [
        `Send any prompt and I will keep a separate Claude session per topic in ${workdir(chatId)}.`,
        `Current model: ${getChatModel(chatId)}`,
        'Commands: /project, /status, /auth, /login, /login <code>, /reset, /model, /model fable, /model sonnet-5.5, /model claude-opus-5',
      ].join('\n'),
      message.message_id,
    );
    return;
  }

  if (text === '/status') {
    const session = getChatState(chatId);
    const auth = await getAuthStatus();
    await sendMessage(
      chatId,
      `Claude bridge is ${activeTasks.has(stateKey(chatId)) ? 'busy' : 'idle'}.\nworkdir: ${workdir(chatId)}\nmodel: ${getChatModel(chatId)}\nsession: ${session?.sessionId || 'none'}\nauth: ${auth.loggedIn ? `logged in (${auth.authMethod || 'unknown'})` : 'not logged in'}`,
      message.message_id,
    );
    return;
  }

  if (text === '/auth') {
    const auth = await getAuthStatus();
    await sendMessage(
      chatId,
      auth.loggedIn
        ? `Claude auth is valid.\nauth: ${auth.authMethod || 'unknown'}`
        : `Claude auth is not valid.\nSend /login to get an auth link.`,
      message.message_id,
    );
    return;
  }

  if (text === '/login' || text.startsWith('/login ')) {
    const code = text.slice('/login'.length).trim();
    if (!code) {
      await beginLogin(chatId, message.message_id);
    } else {
      await finishLogin(chatId, code, message.message_id);
    }
    return;
  }

  if (text === '/model' || text.startsWith('/model ')) {
    const requested = text.slice('/model'.length).trim().toLowerCase();
    if (!requested) {
      await sendMessage(
        chatId,
        `Current model: ${getChatModel(chatId)}\nAvailable: fable, claude-fable-5, sonnet, sonnet-5.5, claude-sonnet-5-5, sonnet-5, claude-sonnet-5, opus, claude-opus-5\nUse: /model sonnet-5.5`,
        message.message_id,
      );
      return;
    }

    const model = MODEL_ALIASES[requested];
    if (!model) {
      await sendMessage(
        chatId,
        `Unknown model: ${requested}\nAvailable: fable, claude-fable-5, sonnet, sonnet-5.5, claude-sonnet-5-5, sonnet-5, claude-sonnet-5, opus, claude-opus-5`,
        message.message_id,
      );
      return;
    }

    setChatModel(chatId, model);
    await sendMessage(chatId, `Model set to ${model}. Context/session is unchanged.`, message.message_id);
    return;
  }

  if (text === '/reset') {
    clearChatSession(chatId);
    await sendMessage(chatId, 'Cleared Claude context for this chat.', message.message_id);
    return;
  }

  activeTasks.set(stateKey(chatId), true);

  try {
    await sendChatAction(chatId);
    const result = await projectQueues.enqueue(workdir(chatId), () => runClaude(chatId, text));

    if (result.code === 0 && result.parsed && !result.parsed.is_error) {
      await sendMessage(chatId, result.parsed.result || 'Claude completed with no final message.', message.message_id);
      return;
    }

    const failure = [
      result.timedOut ? `Claude timed out after ${Math.round(TASK_TIMEOUT_MS / 60000)} minutes.` : `Claude failed (exit ${result.code ?? result.signal ?? 'unknown'}).`,
      result.parsed?.result,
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
  console.log(`Claude Telegram bridge started: default_model=${DEFAULT_MODEL} workdir=${WORKDIR}`);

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
        if (message && allowed(message, ALLOWED_CHAT_ID) && acceptsBotMessage(message, 'giuliowd_bot')) {
          const key = scopeKey(message.chat.id, message.message_thread_id);
          console.log(`Telegram message received: scope=${key}`);
          context.run({ key, threadId: message.message_thread_id }, () => {
            topicQueues.enqueue(key, () => handleMessage(message)).catch(error => console.error('Topic handler failed:', error.message));
          });
        }
      }
    } catch (error) {
      console.error(new Date().toISOString(), error);
      await delay(5000);
    }
  }
}

require('./oncall.cjs').startOncall({
  socketPath: '/home/ubuntu/.claude-oncall.sock',
  receiptsPath: '/home/ubuntu/.claude-oncall-receipts.json',
  loadChats: () => loadJson(STATE_FILE, { chats: {} }).chats,
  topicQueues, projectQueues, workdir, runClaude, sendMessage,
});

poll().catch((error) => {
  console.error(error);
  process.exit(1);
});
