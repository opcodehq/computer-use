import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

test('hosts receive compact observations and can cancel a wait over MCP', { timeout: 30_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cu-mcp-'));
  const driver = join(dir, 'driver');
  await writeFile(driver, `#!${process.execPath}
import {createInterface} from 'node:readline';
let count=0;
createInterface({input:process.stdin}).on('line',line=>{
 const r=JSON.parse(line);let data={};
 if(r.method==='changes'){console.log(JSON.stringify({id:r.id,ok:false,error:{code:'InvalidRequest',message:'Unknown method.',delivery:'notDispatched'}}));return;}
 if(r.method==='apps')data=[{pid:42,name:'Fixture'}];
 if(r.method==='snapshot'){const id='s'+count++;const node=(i,role,name)=>({ref:id+':'+i,name,role,value:'',actions:role==='AXButton'?['AXPress']:[],depth:i?1:0,enabled:true});
  data={id,source:'ax',pid:42,windowId:7,title:'Fixture',truncated:false,nodes:[node(0,'AXWindow','Fixture'),...Array.from({length:500},(_,i)=>node(i+1,'AXGroup','')),node(501,'AXButton',process.platform==='darwin'?String(r.collapse)+r.nodeLimit:'true2500')]};}
 console.log(JSON.stringify({id:r.id,ok:true,data}));
});`, { mode: 0o700 });
  const client = new Client({ name: 'test', version: '1' });
  const env = { ...process.env, JEV_DRIVER_PATH: driver, JEV_SETTINGS_PATH: join(dir, 'missing') } as Record<string, string>;
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [resolve('src/tool/cli.ts'), 'mcp', '--no-preview'], env, stderr: 'ignore' }));
    const call = async (name: string, args: Record<string, unknown>) => {
      const reply = await client.callTool({ name, arguments: args }) as any;
      return { error: reply.isError === true, text: reply.content[0].text as string, value: JSON.parse(reply.content[0].text) };
    };
    const observed = await call('desktop_observe', { app: '42', windowId: 7 });
    assert.ok(observed.text.length < 1000, `${observed.text.length} bytes`);
    assert.deepEqual([observed.value.view, observed.value.pid, observed.value.windowId], ['compact', 42, 7]);
    assert.deepEqual(observed.value.controls, [{ ref: 's0:501', role: 'AXButton', name: 'true2500', actions: ['press'] }]);
    const acted = await call('desktop_execute', { app: '42', snapshotId: 's0', ref: 's0:501', operation: 'press' });
    assert.deepEqual([acted.value.dispatched, acted.value.snapshot.view, acted.value.snapshot.id], [true, 'compact', 's1']);
    assert.equal((await call('desktop_observe', { app: '42', detail: 'full' })).value.nodes.length, 502);
    assert.equal((await call('desktop_observe', { app: '42', detail: 'everything' })).error, true);
    const missed = await call('desktop_wait', { app: '42', waitText: 'never', timeoutMs: 300 });
    assert.deepEqual([missed.error, missed.value.status, missed.value.dispatched, missed.value.snapshot.view], [false, 'notObserved', false, 'compact']);
    // Stopping a turn abandons the request; the session is usable straight away.
    const stop = new AbortController();
    const waiting = client.callTool({ name: 'desktop_wait', arguments: { app: '42', waitText: 'never', timeoutMs: 30_000 } }, undefined, { signal: stop.signal });
    setTimeout(() => stop.abort(), 500);
    await assert.rejects(waiting);
    await new Promise(done => setTimeout(done, 200));
    assert.equal((await call('desktop_observe', { app: '42' })).error, false);
  } finally { await client.close(); await rm(dir, { recursive: true, force: true }); }
});

test('the built command starts under Node and Bun', { timeout: 60_000 }, async () => {
  const { build } = await import('esbuild');
  const { spawnSync } = await import('node:child_process');
  // Build exactly what scripts/build.mjs ships, without touching dist.
  const { commandBuild } = await import('../scripts/command-build.mjs' as string);
  const dir = await mkdtemp(join(resolve('node_modules'), '.cu-bundle-'));
  try {
    const outfile = join(dir, 'cli.mjs');
    await build({ ...await commandBuild(), outfile });
    for (const runtime of ['node', 'bun']) {
      const run = spawnSync(runtime, [outfile, '--help'], { encoding: 'utf8' });
      assert.match(run.stdout, /native computer driver/, `${runtime}: ${run.stderr.slice(0, 400)}`);
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
});
