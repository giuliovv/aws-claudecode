const {test}=require('node:test');
const assert=require('node:assert/strict');
const {PROJECTS,projectFromName,scopeKey}=require('./topic-routing.cjs');
test('Ski MCP has its own project directory and topic scope',()=>{
 assert.equal(projectFromName('Ski MCP'),'ski');
 assert.equal(PROJECTS.ski,'/home/ubuntu/ski-mcp');
 assert.notEqual(PROJECTS.ski,PROJECTS.management);
 assert.notEqual(scopeKey(-100,10),scopeKey(-100,11));
});
