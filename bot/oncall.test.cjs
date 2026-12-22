const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');const os=require('node:os');const path=require('node:path');const http=require('node:http');
const {once}=require('node:events');
const {target,startOncall}=require('./oncall.cjs');
const {context,Queues}=require('./topic-routing.cjs');
test('oncall requires exactly one configured House Swipe topic',()=>{
 assert.throws(()=>target({'123':{sessionId:'private'}}));
 assert.deepEqual(target({'123':{sessionId:'private'},'-100:3':{project:'houseswipe'}}),{key:'-100:3',chatId:-100,threadId:3});
 assert.throws(()=>target({'-100:3':{project:'houseswipe'},'-100:4':{project:'houseswipe'}}));
});
test('oncall shares topic and project queues, resumes correct scope, deduplicates and supports delivery-only test',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'oncall-'));
 const socketPath=path.join(dir,'socket');const events=[];const topicQueues=new Queues();const projectQueues=new Queues();
 let release;const gate=new Promise(r=>release=r);
 const occupied=topicQueues.enqueue('-100:3',()=>gate);
 const server=startOncall({socketPath,receiptsPath:path.join(dir,'receipts'),loadChats:()=>({'-100:3':{project:'houseswipe'},'123':{sessionId:'private'}}),topicQueues,projectQueues,
 workdir:()=>'/house',runClaude:async()=>{events.push(['run',context.getStore().key]);return {code:0,parsed:{result:'investigated'}};},
 sendMessage:async(chat,text)=>events.push(['send',chat,context.getStore().threadId,text])});
 await once(server,'listening');
 const request=(payload)=>new Promise((resolve,reject)=>{
  const req=http.request({socketPath,path:'/oncall',method:'POST'},res=>{let body='';res.on('data',c=>body+=c);res.on('end',()=>resolve({status:res.statusCode,...JSON.parse(body)}));});
  req.on('error',reject);req.end(JSON.stringify(payload));
 });
 try{
  const pending=request({id:'a',prompt:'test'});
  await new Promise(r=>setTimeout(r,20));assert.equal(events.length,0);
  release();await occupied;
  assert.equal((await pending).scope,'-100:3');
  assert.deepEqual(events,[['run','-100:3'],['send',-100,3,'investigated']]);
  await request({id:'a',prompt:'test'});assert.equal(events.length,2);
  await request({id:'b',prompt:'test',testOnly:true});assert.equal(events.filter(x=>x[0]==='run').length,1);
  assert.match(events.at(-1)[3],/No investigation/);
  assert.equal(fs.statSync(socketPath).mode & 0o777,0o600);
 }finally{await new Promise(r=>server.close(r));fs.rmSync(dir,{recursive:true,force:true});}
});
