#!/usr/bin/env bun
import {parseArgs} from 'node:util';
import {spawn} from 'node:child_process';
import {mkdir,writeFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {odysseys2} from '../src/benchmark/suites.js';
import {OpcodeComputer,runAgent} from '../src/benchmark/host-agent.js';
import {readCredential} from '../src/desktop/client.js';

const {values}=parseArgs({options:{
  dataset:{type:'string'},model:{type:'string'},effort:{type:'string',default:'medium'},
  'task-id':{type:'string'},'credential-file':{type:'string'},output:{type:'string'},
  'max-steps':{type:'string',default:'100'},'timeout-seconds':{type:'string',default:'3600'},
  'dry-run':{type:'boolean'}, 'reset-command':{type:'string'},
}});
if(!values.dataset||!values.model)throw new Error('Supply --dataset PATH --model EXACT_ID; optionally --task-id cmub-NNN --dry-run.');
const dataset=await odysseys2(resolve(values.dataset));
const tasks=dataset.tasks.filter(t=>!values['task-id']||t.id===values['task-id']);
if(!tasks.length)throw new Error('No matching tasks.');
const maxSteps=Number(values['max-steps']),timeoutMs=Number(values['timeout-seconds'])*1000;
if(!Number.isSafeInteger(maxSteps)||maxSteps<1||maxSteps>1000||!Number.isFinite(timeoutMs)||timeoutMs<=0||timeoutMs>7_200_000)
  throw new Error('Invalid step/time budget.');
const manifest={schemaVersion:1,suite:'Odysseys2',version:dataset.version,datasetSha256:dataset.sha256,
  model:values.model,effort:values.effort,driver:'opcode',observation:'screenshots',maxSteps,timeoutMs,
  taskIds:tasks.map(t=>t.id),judge:'not run',officialReproduction:false,
  note:'Public tasks; independent runner. No published leaderboard equivalence is claimed.'};
if(values['dry-run']) {console.log(JSON.stringify(manifest,null,2));process.exit(0);}
if(!values.output||!values['credential-file'])throw new Error('Execution requires --output NEW_DIRECTORY and --credential-file SCOPED_AGENT_FILE.');
const reset=values['reset-command']?JSON.parse(values['reset-command']):undefined;
if(reset&&(!Array.isArray(reset)||!reset.length||!reset.every(v=>typeof v==='string')))throw new Error('reset-command must be a JSON argv array.');
if(tasks.length>1&&!reset)throw new Error('Multi-task runs require --reset-command JSON_ARGV to reset the isolated desktop before each task.');
const output=resolve(values.output);
await mkdir(output,{recursive:false,mode:0o700});
await writeFile(join(output,'manifest.json'),JSON.stringify(manifest,null,2),{mode:0o600});
const credential=await readCredential(values['credential-file']);
for(const task of tasks) {
  if(reset)await new Promise<void>((done,reject)=>{
    const child=spawn(reset[0],[...reset.slice(1),task.start_url],{stdio:'inherit',shell:false});
    const timer=setTimeout(()=>{child.kill();reject(new Error('Environment reset timed out.'));},120000);
    child.on('error',reject);child.on('exit',code=>{clearTimeout(timer);code===0?done():reject(new Error('Environment reset failed.'));});
  });
  const attempt=join(output,task.id);await mkdir(attempt,{mode:0o700});
  // Rubrics are never included in the agent prompt or offered tools.
  const computer=await new OpcodeComputer(credential).open();
  const report=await runAgent({model:values.model,effort:values.effort!,
    instruction:`Starting URL: ${task.start_url}\n${task.instruction}`,output:attempt,maxSteps,timeoutMs},computer);
  console.log(JSON.stringify({taskId:task.id,...report}));
  // A fresh desktop/profile is required between tasks. A multi-task run must
  // be owned by an environment-reset runner, not silently reuse live state.

}
