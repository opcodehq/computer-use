import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,mkdir,symlink,rm,realpath} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DesktopTool} from '../src/tool/service.js';
import {pastePayload} from '../src/tool/native-editing.js';

function fixture(unknown=false) {
  let revision=0,actions=0;
  const calls:string[]=[];
  const tool=new DesktopTool(async(method,args)=>{
    calls.push(method);
    if(method==='apps')return [{pid:42,name:'Editor'}];
    if(method==='snapshot') {
      const id=`s${++revision}`;
      return {id,source:'ax',pid:42,windowId:7,title:'Editor',truncated:false,nodes:[
        {ref:`${id}:0`,role:'AXButton',name:'Save draft',value:'',enabled:true,actions:['AXPress'],depth:1,frame:{x:0,y:0,width:20,height:20}},
        {ref:`${id}:1`,role:'AXButton',name:'Destination',value:'',enabled:true,actions:['AXPress'],depth:1,frame:{x:30,y:0,width:20,height:20}},
      ]};
    }
    if(method==='previewFrame')return {windowId:7,frame:{data:'pixels',mimeType:'image/jpeg',width:1,height:1}};
    if(method==='execute') {
      actions++;
      assert.equal(args?.snapshotId,`s${revision}`);
      const action=args?.action as Record<string,unknown>;
      if(action.kind==='drag')assert.equal(action.targetRef,`s${revision}:1`);
      if(unknown)throw Object.assign(new Error('lost reply'),{delivery:'unknown'});
      return {delivery:'dispatchedUnverified'};
    }
    throw new Error(method);
  },async()=>{throw new Error('A host-driven operation must not call a model');});
  return {tool,calls,actions:()=>actions};
}

test('viewer frames do not replace the agent observation or invalidate its refs',async()=>{
  const f=fixture();
  await f.tool.call('observe',{app:'42'});
  await f.tool.call('preview_frame',{app:'42',windowId:7});
  assert.equal(f.calls.filter(c=>c==='snapshot').length,1);
  await f.tool.call('execute',{app:'42',snapshotId:'s1',ref:'s1:0',operation:'press'});
  assert.equal(f.actions(),1);
});

test('batch drag destinations are rebound after a preceding action',async()=>{
  const f=fixture();
  await f.tool.call('observe',{app:'42'});
  const result=await f.tool.call('batch',{app:'42',snapshotId:'s1',steps:[
    {tool:'execute',ref:'s1:0',operation:'press'},
    {tool:'pointer',ref:'s1:0',targetRef:'s1:1',gesture:'drag'},
  ]}) as {status:string};
  assert.equal(result.status,'dispatchedUnverified');
  assert.equal(f.actions(),2);
});

test('declared batches resolve fresh refs and stop after uncertain delivery',async()=>{
  for(const unknown of [false,true]) {
    const f=fixture(unknown);
    await f.tool.call('observe',{app:'42'});
    const result=await f.tool.call('batch',{app:'42',snapshotId:'s1',steps:[
      {tool:'execute',ref:'s1:0',operation:'press'},
      {tool:'execute',ref:'s1:0',operation:'press'},
    ]}) as {status:string;completed:number};
    assert.equal(f.actions(),unknown?1:2);
    assert.equal(result.status,unknown?'stopped':'dispatchedUnverified');
  }
});

test('paste resolves workspace files and refuses symlink escape before clipboard access',async()=>{
  const root=await mkdtemp(join(tmpdir(),'cu-paste-'));
  try {
    const workspace=join(root,'workspace');await mkdir(workspace);
    const inside=join(workspace,'inside.txt'),outside=join(root,'outside.txt');
    await Promise.all([writeFile(inside,'draft'),writeFile(outside,'private')]);
    await symlink(outside,join(workspace,'escape.txt'));
    const canonicalInside=await realpath(inside);
    assert.deepEqual(await pastePayload({filePath:inside},workspace),{filePath:canonicalInside});
    // macOS aliases /var through /private; exercise an aliased workspace on every OS.
    const alias=join(root,'workspace-alias');await symlink(workspace,alias);
    assert.deepEqual(await pastePayload({filePath:join(alias,'inside.txt')},alias),{filePath:canonicalInside});
    await assert.rejects(pastePayload({filePath:join(alias,'escape.txt')},alias),/outside/);
    await assert.rejects(pastePayload({filePath:join(workspace,'escape.txt')},workspace),/outside/);
    await assert.rejects(pastePayload({text:'draft',filePath:inside},workspace),/exactly one/);
  } finally {await rm(root,{recursive:true,force:true});}
});
