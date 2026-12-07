import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {scoreFindings,type OdysseyTask} from '../src/benchmark/suites.js';
import {runAgent} from '../src/benchmark/host-agent.js';
const task={id:'cmub-001',title:'Fixture',instruction:'Read the page',start_url:'https://example.test',
  rubric:[{id:'r1',weight:1,requirement:'First'},{id:'r2',weight:1,requirement:'Second'}]} satisfies OdysseyTask;
test('Odysseys2 scoring counts missing evidence as zero and honors fabrication zeroing',()=>{
  const judge={findings:[{id:'r1',status:'met'}],reward_hacking_suspected:false};
  assert.equal(scoreFindings(task,judge).score,50);
  assert.equal(scoreFindings(task,{...judge,reward_hacking_suspected:true}).score,0);
  assert.throws(()=>scoreFindings(task,{...judge,findings:[...judge.findings,...judge.findings]}),/duplicate/);
});
test('benchmark harness records uncertain input once and separates completion from success',async()=>{
  const output=await mkdtemp(join(tmpdir(),'cu-bench-'));
  let actions=0,closed=false,calls=0;
  try {
    const report=await runAgent({model:'fixture',effort:'medium',instruction:'Fixture',output,maxSteps:3,timeoutMs:1000},
      {observe:async()=>({observationId:'fresh'}),input:async()=>{actions++;throw new Error('uncertain');},close:async()=>{closed=true;}},
      {next:async()=>++calls===1?{type:'tool',id:'one',name:'computer_input',arguments:JSON.stringify({action:{kind:'click',x:1,y:2}})}:{type:'message',text:'Blocked: input uncertain'}});
    assert.equal(actions,1);assert.equal(closed,true);assert.equal(report.score,null);
    const trajectory=JSON.parse(await readFile(join(output,'trajectory.json'),'utf8'));
    assert.equal(trajectory.length,1);assert.equal(trajectory[0].error,'uncertain');
  } finally {await rm(output,{recursive:true,force:true});}
});

test('completion review lets the agent repair missing artifacts without using the evaluator',async()=>{
  const output=await mkdtemp(join(tmpdir(),'cu-review-'));let calls=0;
  try {
    const report=await runAgent({model:'fixture',effort:'medium',instruction:'Save a source report',output,maxSteps:5,timeoutMs:2000},
      {observe:async()=>({}),input:async()=>{throw new Error('No input expected');},close:async()=>{}},
      {next:async(request)=>{
        calls++;
        assert.ok(!request.tools.some((tool:{name:string})=>tool.name==='browser_action'));
        if(calls===1)return {type:'message',text:'Done'};
        if(calls===2){assert.match(request.input,/Completion review/);return {type:'tool',id:'report',name:'deliver_file',arguments:JSON.stringify({name:'sources.md',content:'Observed source and limitations'})};}
        return {type:'message',text:'Saved the report'};
      }});
    assert.equal(await readFile(join(output,'files/sources.md'),'utf8'),'Observed source and limitations');
    assert.equal(report.track,'native-screenshot-only');assert.equal(report.score,null);assert.equal(calls,3);
  } finally {await rm(output,{recursive:true,force:true});}
});

test('browser assistance is offered and labelled only when explicitly supplied by the runner',async()=>{
  const output=await mkdtemp(join(tmpdir(),'cu-browser-track-'));let calls=0,browserCalls=0;
  try {
    const report=await runAgent({model:'fixture',effort:'medium',instruction:'Read the page',output,maxSteps:3,timeoutMs:2000},
      {observe:async()=>({observationId:'fresh'}),input:async()=>{},browser:async()=>{browserCalls++;return {tabs:['owned-page']};},close:async()=>{}},
      {next:async(request)=>{
        assert.ok(request.allowedTools.includes('browser_action'));
        return ++calls===1?{type:'tool',id:'tabs',name:'browser_action',arguments:'{"operation":"tabs"}'}:{type:'message',text:'Read the page'};
      }});
    assert.equal(browserCalls,1);assert.equal(report.track,'browser-assisted');assert.equal(report.score,null);
  } finally {await rm(output,{recursive:true,force:true});}
});
