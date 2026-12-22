const {test}=require('node:test');const assert=require('node:assert/strict');
const fs=require('node:fs');const os=require('node:os');const path=require('node:path');const vm=require('node:vm');
const {createRequire}=require('node:module');const {EventEmitter}=require('node:events');
const {context}=require('./topic-routing.cjs');
test('Codex topic setup, project cwd, lock, resume, reset, reply routing and private context',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'codex-topics-'));const state=path.join(dir,'state.json');
 fs.writeFileSync(state,JSON.stringify({chats:{'123':{threadId:'original'}}}));
 const commands=[];const sent=[];
 const realRequire=createRequire(__filename);
 const sandbox={require:name=>name==='child_process'?{spawn:(binary,args,options)=>{
  commands.push({binary,args,options});const child=new EventEmitter();child.stdout=new EventEmitter();child.stderr=new EventEmitter();child.kill=()=>{};
  setImmediate(()=>{child.stdout.emit('data',Buffer.from(JSON.stringify({type:'thread.started',thread_id:'codex-topic'})+'\n'+JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'ok'}})+'\n'));child.emit('close',0);});return child;
 }}:realRequire(name),process:{env:{CODEX_TELEGRAM_BOT_TOKEN:'test',CODEX_ALLOWED_CHAT_ID:'123'}},console,setTimeout,clearTimeout};
 vm.createContext(sandbox);
 const source=fs.readFileSync(path.join(__dirname,'local-codex-telegram.js'),'utf8').split('\npoll().catch')[0].replace("'/home/ubuntu/.codex-telegram-state.json'",JSON.stringify(state));
 vm.runInContext(source,sandbox);sandbox.capture=async(method,payload)=>sent.push({method,payload});vm.runInContext('telegram = capture',sandbox);
 try{
  await context.run({key:'-100:41',threadId:41},async()=>{
   sandbox.message={chat:{id:-100,type:'supergroup'},from:{id:123},message_id:1,text:'/project@chatgiuliowd_bot management'};
   await vm.runInContext('handleMessage(message)',sandbox);
   assert.equal(vm.runInContext('workdir(-100)',sandbox),'/home/ubuntu/giuliowd');
   sandbox.message.text='@chatgiuliowd_bot hello';await vm.runInContext('handleMessage(message)',sandbox);
   assert.equal(commands[0].binary,'flock');assert(commands[0].args.includes('--no-fork'));
   assert.equal(commands[0].options.cwd,'/home/ubuntu/giuliowd');
   assert.equal(sent.at(-1).payload.message_thread_id,41);
   sandbox.message.text='@chatgiuliowd_bot continue';await vm.runInContext('handleMessage(message)',sandbox);
   assert(commands[1].args.includes('resume'));assert(commands[1].args.includes('codex-topic'));
   sandbox.message.text='/reset@chatgiuliowd_bot';await vm.runInContext('handleMessage(message)',sandbox);
   assert.equal(vm.runInContext('getChatSession(-100).threadId',sandbox),undefined);
   assert.equal(vm.runInContext('getChatSession(-100).project',sandbox),'management');
   const count=sent.length;sandbox.message.text='@giuliowd_bot hello';await vm.runInContext('handleMessage(message)',sandbox);assert.equal(sent.length,count);
   sandbox.message.text='plain topic prompt';await vm.runInContext('handleMessage(message)',sandbox);assert.equal(sent.length,count+1);
   sandbox.message.chat.id=-1005857745074;sandbox.message.text='/project robots';await vm.runInContext('handleMessage(message)',sandbox);assert.equal(sent.length,count+1);
  });
  assert.equal(vm.runInContext('getChatSession(123).threadId',sandbox),'original');
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
