#!/usr/bin/env node
require("node:dns").setDefaultResultOrder("ipv4first");
const fs = require('fs');
const { spawn, spawnSync } = require('child_process');
const os = require('os');
const path = require('path');

const TELEGRAM_TOKEN = process.env.CODEX_TELEGRAM_BOT_TOKEN || '';
const MODEL = process.env.CODEX_MODEL || 'gpt-5.3-codex';
const WORKDIR = process.env.CODEX_WORKDIR || '/home/ubuntu/giuliowd';
const ALLOWED_CHAT_ID = process.env.CODEX_ALLOWED_CHAT_ID || '';
const OFFSET_FILE = '/home/ubuntu/.codex-telegram-offset';
const STATE_FILE = '/home/ubuntu/.codex-telegram-state.json';
const MAX_REPLY_CHARS = 3500;
const MAX_PROCESS_OUTPUT = 12000;
const TASK_TIMEOUT_MS = 20 * 60 * 1000;

if (!TELEGRAM_TOKEN) {
  throw new Error('Missing CODEX_TELEGRAM_BOT_TOKEN');
}

const telegramApiBase = `https://api.telegram.org/bot${TELEGRAM_TOKEN}`;

let busy = false;
let currentTask = 'idle';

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
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

function getChatSession(chatId) {
  const state = loadState();
  return state.chats[String(chatId)] || null;
}

function setChatSession(chatId, threadId) {
  const state = loadState();
  state.chats[String(chatId)] = { threadId, updatedAt: new Date().toISOString() };
  saveState(state);
}

function clearChatSession(chatId) {
  const state = loadState();
  delete state.chats[String(chatId)];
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
      text: chunk,
      reply_to_message_id: replyToMessageId,
      allow_sending_without_reply: true,
      disable_web_page_preview: true,
    });
  }
}

function isAllowedChat(chatId) {
  return !ALLOWED_CHAT_ID || String(chatId) === ALLOWED_CHAT_ID;
}

function runCodex(chatId, prompt) {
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
        WORKDIR,
        '-m',
        MODEL,
        '--json',
        prompt,
      ];

    const child = spawn('codex', args, {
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

// /login [main]: ChatGPT device-code sign-in for Codex, driven from Telegram. Default signs in the container worker's own CODEX_HOME
// (~/.codex-worker), which is mounted into the shape-worker container; "main" re-signs this bridge's own login. The login runs
// in the background so the poll loop is not blocked while you complete it in a browser.
let loginProcess = null;
function startDeviceLogin(chatId, target) {
  if (loginProcess) return sendMessage(chatId, 'A login is already in progress. Finish it or wait for it to expire (15 minutes).');
  const home = target === 'main' ? path.join(os.homedir(), '.codex') : path.join(os.homedir(), '.codex-worker');
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  // `script` gives codex a pseudo-terminal; without one it prints nothing until the login finishes.
  const child = spawn('script', ['-qfc', 'codex login --device-auth', '/dev/null'], { env: { ...process.env, CODEX_HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
  loginProcess = child;
  let output = '';
  let announced = false;
  const timer = setTimeout(() => child.kill('SIGTERM'), 15 * 60 * 1000);
  const onData = (chunk) => {
    output += chunk.toString().replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
    const url = output.match(/https:\/\/\S+\/codex\/device/);
    const code = output.match(/\b[A-Z0-9]{4}-[A-Z0-9]{5}\b/);
    if (!announced && url && code) {
      announced = true;
      sendMessage(chatId, `Sign in to ChatGPT for Codex (${target === 'main' ? 'bridge' : 'worker'} login):\n1. Open ${url[0]}\n2. Enter the code ${code[0]} (expires in 15 minutes)\nOnly continue if you started this.`).catch((e) => console.error(e));
    }
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('close', (code) => {
    clearTimeout(timer);
    loginProcess = null;
    const status = spawnSync('codex', ['login', 'status'], { env: { ...process.env, CODEX_HOME: home }, encoding: 'utf8' });
    const line = `${status.stdout || ''}${status.stderr || ''}`.trim().split('\n')[0] || 'unknown';
    sendMessage(chatId, code === 0 ? `Login finished: ${line}` : `Login did not complete (exit ${code}). Status: ${line}. Send /login to try again.`).catch((e) => console.error(e));
  });
  child.on('error', (e) => { loginProcess = null; sendMessage(chatId, `Could not start login: ${e.message}`).catch(() => {}); });
  return Promise.resolve();
}

async function handleMessage(message) {
  const chatId = message.chat && message.chat.id;
  if (!chatId || !isAllowedChat(chatId)) {
    return;
  }

  const text = (message.text || '').trim();
  if (!text) {
    await sendMessage(chatId, 'Send a text prompt for Codex.', message.message_id);
    return;
  }

  if (text === '/start' || text === '/help') {
    await sendMessage(chatId, `Send any prompt and I will keep a Codex session per chat in ${WORKDIR} using model ${MODEL}. Use /reset to clear context.`, message.message_id);
    return;
  }

  if (text === '/status') {
    const status = busy ? `busy: ${currentTask}` : 'idle';
    const session = getChatSession(chatId);
    await sendMessage(chatId, `Codex bot is ${status}.\nworkdir: ${WORKDIR}\nmodel: ${MODEL}\nthread: ${session && session.threadId ? session.threadId : 'none'}`, message.message_id);
    return;
  }

  if (text === '/login' || text === '/login main' || text === '/login worker') {
    await startDeviceLogin(chatId, text === '/login main' ? 'main' : 'worker');
    return;
  }

  if (text === '/reset') {
    clearChatSession(chatId);
    await sendMessage(chatId, 'Cleared Codex context for this chat.', message.message_id);
    return;
  }

  if (busy) {
    await sendMessage(chatId, `Codex is busy with ${currentTask}. Try again after it finishes.`, message.message_id);
    return;
  }

  busy = true;
  currentTask = `chat ${chatId} at ${new Date().toISOString()}`;

  try {
    const result = await runCodex(chatId, text);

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
    busy = false;
    currentTask = 'idle';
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
        if (update.message) {
          await handleMessage(update.message);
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
