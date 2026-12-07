#!/usr/bin/env bun
// Cua Bench bridge: stdout is RPC only; it never contains model credentials.
import {parseArgs} from 'node:util';
import {readFile} from 'node:fs/promises';
import {createInterface} from 'node:readline';
import {runAgent,type ComputerTransport} from '../src/benchmark/host-agent.js';
const {values}=parseArgs({options:{model:{type:'string'},effort:{type:'string',default:'medium'},
  'task-file':{type:'string'},output:{type:'string'},browser:{type:'boolean'},'max-steps':{type:'string',default:'100'},'timeout-seconds':{type:'string',default:'3600'}}});
if(!values.model||!values['task-file']||!values.output)throw new Error('Supply --model --task-file --output.');
let sequence=0;
const pending=new Map<number,{resolve:(value:any)=>void;reject:(error:Error)=>void}>();
const lines=createInterface({input:process.stdin});
lines.on('line',line=>{const reply=JSON.parse(line);const waiter=pending.get(reply.id);if(!waiter)return;pending.delete(reply.id);
  reply.error?waiter.reject(new Error(reply.error)):waiter.resolve(reply.result);});
lines.on('close',()=>{for(const waiter of pending.values())waiter.reject(new Error('Benchmark environment disconnected.'));pending.clear();});
function request(method:string,args:unknown,signal:AbortSignal) {
  signal.throwIfAborted();
  return new Promise<any>((resolve,reject)=>{
    const id=++sequence;
    const abort=()=>{pending.delete(id);reject(new Error('Benchmark request timed out.'));};
    signal.addEventListener('abort',abort,{once:true});
    pending.set(id,{resolve:value=>{signal.removeEventListener('abort',abort);resolve(value);},reject:error=>{signal.removeEventListener('abort',abort);reject(error);}});
    process.stdout.write(JSON.stringify({id,method,args})+'\n');
  });
}
const computer:ComputerTransport={observe:signal=>request('observe',{},signal),
  input:(action,signal)=>request('input',{action},signal),close:async()=>{}};
if(values.browser)computer.browser=(input,signal)=>request('browser',input,signal);
try {
  const result=await runAgent({model:values.model,effort:values.effort!,instruction:await readFile(values['task-file'],'utf8'),
    output:values.output,maxSteps:Number(values['max-steps']),timeoutMs:Number(values['timeout-seconds'])*1000},computer);
  process.stdout.write(JSON.stringify({method:'finished',result})+'\n');
} finally {lines.close();process.stdin.pause();}
