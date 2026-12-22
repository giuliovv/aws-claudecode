'use strict';
const http = require('node:http');
const fs = require('node:fs');
const { context } = require('./topic-routing.cjs');
function target(chats) {
  const found = Object.entries(chats).filter(([key, value]) => value.project === 'houseswipe' && /^-\d+:\d+$/.test(key));
  if (found.length !== 1) throw Error('Exactly one House Swipe topic must be configured');
  const [key] = found[0];
  const [chatId, threadId] = key.split(':').map(Number);
  return { key, chatId, threadId };
}
function startOncall({ socketPath, loadChats, topicQueues, projectQueues, workdir, runClaude, sendMessage, receiptsPath }) {
  if (fs.existsSync(socketPath)) fs.unlinkSync(socketPath);
  const server = http.createServer(async (req, res) => {
    const reply = (code, body) => { res.writeHead(code, {'content-type':'application/json'}); res.end(JSON.stringify(body)); };
    if (req.method !== 'POST' || req.url !== '/oncall') return reply(404,{error:'Not found'});
    try {
      let body = '';
      for await (const chunk of req) { body += chunk; if (body.length > 128000) throw Error('Request too large'); }
      const { id, prompt, testOnly = false } = JSON.parse(body);
      if (typeof id !== 'string' || !id || typeof prompt !== 'string' || !prompt) throw Error('id and prompt required');
      const destination = target(loadChats());
      await context.run(destination, () => topicQueues.enqueue(destination.key, async () => {
        const receipts = fs.existsSync(receiptsPath) ? JSON.parse(fs.readFileSync(receiptsPath,'utf8')) : {};
        if (receipts[id]) return;
        let text;
        if (testOnly) text = 'House Swipe on-call test: alert reached the project topic through its shared queue. No investigation was started.';
        else {
          const result = await projectQueues.enqueue(workdir(destination.chatId), () => runClaude(destination.chatId, prompt));
          text = result.code === 0 && result.parsed && !result.parsed.is_error
            ? result.parsed.result || 'House Swipe on-call investigation completed.'
            : 'House Swipe alert: Claude could not complete the investigation.\n\n' + prompt;
        }
        await sendMessage(destination.chatId, text);
        receipts[id] = new Date().toISOString();
        const recent = Object.fromEntries(Object.entries(receipts).slice(-500));
        fs.writeFileSync(receiptsPath+'.tmp', JSON.stringify(recent),{mode:0o600});
        fs.renameSync(receiptsPath+'.tmp',receiptsPath);
      }));
      reply(200,{delivered:true,scope:destination.key});
    } catch (error) { reply(503,{error:error.message}); }
  });
  server.listen(socketPath, () => fs.chmodSync(socketPath,0o600));
  return server;
}
module.exports = { target, startOncall };
