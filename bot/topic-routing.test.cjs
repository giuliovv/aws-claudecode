const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { context, scopeKey, allowed, projectFromName, Queues } = require('./topic-routing.cjs');
test('topics and private sessions have distinct stable keys', () => {
  assert.equal(scopeKey(123), '123');
  assert.notEqual(scopeKey(-100, 2), scopeKey(-100, 3));
});
test('only owner messages are authorized, including groups', () => {
  assert(allowed({ from: { id: 123 } }, '123'));
  assert(!allowed({ from: { id: 456 } }, '123'));
  assert(!allowed({ from: { id: 123, is_bot: true } }, '123'));
  assert(!allowed({ from: { id: 123 } }, ''));
});
test('project names resolve', () => {
  assert.equal(projectFromName('Valid Robots'), 'robots');
  assert.equal(projectFromName('House Swipe'), 'houseswipe');
  assert.equal(projectFromName('Murder Mystery'), 'murder');
});
test('same queue serializes, other queues run concurrently, and errors release queue', async () => {
  const q = new Queues(); const events = [];
  let release; const gate = new Promise(r => { release = r; });
  const a = q.enqueue('a', async () => { events.push('a1'); await gate; events.push('a2'); });
  const b = q.enqueue('a', () => events.push('a3'));
  await q.enqueue('b', () => events.push('b'));
  assert.deepEqual(events, ['a1', 'b']);
  release(); await Promise.all([a,b]);
  assert.deepEqual(events, ['a1','b','a2','a3']);
  await assert.rejects(q.enqueue('a', () => { throw Error('test'); }));
  await q.enqueue('a', () => {});
  assert.equal(q.counts.size, 0);
});
test('bridge preserves legacy session, isolates topic state, routes replies to thread', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-topics-'));
  try {
    const stateFile = path.join(tmp,'state.json');
    fs.writeFileSync(stateFile, JSON.stringify({ chats: { '123': {sessionId:'original'} } }));
    const sandbox = { require:createRequire(__filename), process:{env:{CLAUDE_TELEGRAM_BOT_TOKEN:'test', CLAUDE_ALLOWED_CHAT_ID:'123', CLAUDE_TELEGRAM_STATE_FILE:stateFile},pid:123}, console, setTimeout, clearTimeout };
    vm.createContext(sandbox);
    const source = fs.readFileSync(path.join(__dirname,'local-claude-telegram.js'),'utf8').split("\nrequire('./oncall.cjs')")[0];
    vm.runInContext(source, sandbox);
    const sent=[]; sandbox.capture=(method,payload)=>{sent.push({method,payload});return Promise.resolve({});};
    vm.runInContext('telegram = capture',sandbox);
    await context.run({key:'-100:2',threadId:2},async()=>{
      vm.runInContext("setChatSession(-100, 'topic-two')",sandbox);
      assert.equal(vm.runInContext('getChatState(-100).sessionId',sandbox),'topic-two');
      await vm.runInContext("sendMessage(-100, 'hello', 10)",sandbox);
    });
    context.run({key:'-100:3',threadId:3},()=>{
      assert.equal(vm.runInContext('getChatState(-100)',sandbox),null);
      vm.runInContext("setChatSession(-100, 'topic-three')",sandbox);
    });
    assert.equal(vm.runInContext('getChatState(123).sessionId',sandbox),'original');
    assert.equal(sent[0].payload.message_thread_id,2);
    assert.equal(sent[0].payload.chat_id,-100);
    await context.run({key:'-100:4',threadId:4},async()=>{
      sandbox.message = {chat:{id:-100,type:'supergroup'},from:{id:123},message_id:11,text:'/project@giuliowd_bot murder'};
      await vm.runInContext('handleMessage(message)',sandbox);
      assert.equal(vm.runInContext('workdir(-100)',sandbox),'/home/ubuntu/ny-murder-mystery');
      vm.runInContext("setChatSession(-100, 'fresh'); clearChatSession(-100)",sandbox);
      assert.equal(vm.runInContext('getChatState(-100).sessionId',sandbox),undefined);
      assert.equal(vm.runInContext('getChatState(-100).project',sandbox),'murder');
      const before=sent.length;
      sandbox.message.from.id=456;
      await vm.runInContext('handleMessage(message)',sandbox);
      assert.equal(sent.length,before);
    });

  } finally { fs.rmSync(tmp,{recursive:true,force:true}); }
});
test('management and bot addressing keep the two assistants separate',()=>{
 const { acceptsBotMessage, PROJECTS }=require('./topic-routing.cjs');
 assert.equal(projectFromName('Management'),'management');
 assert.equal(PROJECTS.management,'/home/ubuntu/giuliowd');
 const message=text=>({chat:{type:'supergroup'},text});
 assert(acceptsBotMessage(message('hello'),'giuliowd_bot'));
 assert(!acceptsBotMessage(message('hello'),'chatgiuliowd_bot',true));
 assert(acceptsBotMessage(message('@chatgiuliowd_bot check this'),'chatgiuliowd_bot',true));
 assert(!acceptsBotMessage(message('@chatgiuliowd_bot check this'),'giuliowd_bot'));
 assert(!acceptsBotMessage(message('/reset@giuliowd_bot'),'chatgiuliowd_bot',true));
 assert(acceptsBotMessage(message('/project@chatgiuliowd_bot management'),'chatgiuliowd_bot',true));
 assert(acceptsBotMessage({chat:{type:'private'},text:'hello'},'chatgiuliowd_bot',true));
});
test('both agents use the same operating-system project lock',async()=>{
 const {lockedCommand}=require('./topic-routing.cjs');const {spawn,spawnSync}=require('node:child_process');const {once}=require('node:events');
 const dir='/tmp/agent-project-lock-test-'+process.pid;
 const [binary,args]=lockedCommand(process.execPath,['-e',"console.log('ready');setInterval(()=>{},1000)"],dir);
 const held=spawn(binary,args,{stdio:['ignore','pipe','pipe']});await once(held.stdout,'data');
 try{
  const [next,other]=lockedCommand(process.execPath,['-e','process.exit(0)'],dir);
  assert.equal(spawnSync(next,['--nonblock',...other]).status,1);
 }finally{held.kill('SIGTERM');await once(held,'close');}
 const [next,other]=lockedCommand(process.execPath,['-e','process.exit(0)'],dir);
 assert.equal(spawnSync(next,['--nonblock',...other]).status,0);
});
