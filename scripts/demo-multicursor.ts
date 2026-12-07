#!/usr/bin/env bun
// Real broker/presence traffic on a disposable display. Pointer motion is scripted.
import {spawn} from 'node:child_process';
import {mkdir,readFile,writeFile,stat} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {randomBytes,randomUUID} from 'node:crypto';
import {parseArgs} from 'node:util';
import {startDesktop} from '../src/desktop/server.js';
import {desktopCall,readCredential,writeCredential,type Credential} from '../src/desktop/client.js';
const {values}=parseArgs({options:{display:{type:'string'},output:{type:'string',default:'.context/multicursor'},helper:{type:'string',default:'native/linux/build/cu-x11'}}});
if(process.platform!=='linux')throw new Error('This disposable demo uses Xephyr on Linux. Mac hosts can use desktop-api with explicit task authorization.');
const directory=resolve(values.output!);await mkdir(directory,{recursive:true,mode:0o700});
let display=values.display;
if(!display)for(let n=250;n<500;n++){try{await stat(`/tmp/.X11-unix/X${n}`);}catch{display=`:${n}`;break;}}
if(!display)throw new Error('No unused demo display.');
const authority=join(directory,'Xauthority');
await writeFile(authority,'',{mode:0o600});
const xauth=Bun.spawnSync(['xauth','-f',authority,'add',display,'.',randomBytes(16).toString('hex')]);
if(xauth.exitCode!==0)throw new Error('Could not prepare disposable display authorization.');
const xephyr=spawn('Xephyr',[display,'-screen','1000x700','-nolisten','tcp','-noreset','-auth',authority,'-title','Zuse · named cursor demo'],{stdio:'ignore'});
const env={...process.env,DISPLAY:display,XAUTHORITY:authority,CU_LINUX_DESKTOP:'1'};
let scene:ReturnType<typeof spawn>|undefined,service:Awaited<ReturnType<typeof startDesktop>>|undefined;
let timer:ReturnType<typeof setInterval>|undefined;
let stopped=false;
async function close() {
  if(stopped)return;stopped=true;clearInterval(timer);
  await service?.close();scene?.kill();xephyr.kill();process.exit(0);
}
for(const signal of ['SIGINT','SIGTERM'] as const)process.on(signal,()=>void close());
try {
  for(let i=0;i<100;i++) {
    if(xephyr.exitCode!==null)throw new Error('Disposable Xephyr display failed to start.');
    const probe=Bun.spawnSync([resolve(values.helper!),'list'],{env});
    if(probe.exitCode===0)break;
    await Bun.sleep(50);
    if(i===99)throw new Error('Disposable display did not become ready.');
  }
  scene=spawn('xmessage',['-geometry','920x600+40+40','-title','Zuse multi-cursor · scripted presence demo',
    '-font','-*-fixed-medium-r-normal--20-*-*-*-*-*-*-*','-buttons','',
    'ZUSE / OPCODE\n\nNamed cursor and control handoff demo\n\nTwo scripted participants publish cursor positions.\nThe broker rotates the real control lease between them.\nNo keyboard or mouse input is sent.\n\nThese are presence cursors, not autonomous agents.\nEach real agent would publish its own intended target.'],{env,stdio:'ignore'});
  service=await startDesktop({display,authority,uid:process.getuid!(),generation:randomUUID(),
    helper:resolve(values.helper!),directory:join(directory,'recordings')});
  const host=await readCredential(service.path);
  async function participant(name:string) {
    const grant=await desktopCall(host,'grant',{subject:name,scopes:['observe','viewer-read','presence','input-control'],ttlMs:3600000}) as any;
    const credential={endpoint:host.endpoint,generation:host.generation,token:grant.token};
    const identity=await desktopCall(credential,'presence.join',{name,role:'agent'}) as {id:string};
    return {credential,id:identity.id};
  }
  const agents=await Promise.all([participant('Codex A · demo'),participant('Codex B · demo')]);
  const viewer=await desktopCall(host,'grant',{subject:'demo-viewer',scopes:['viewer-read','presence'],ttlMs:3600000}) as any;
  const link=host.endpoint+'/view#'+encodeURIComponent(viewer.token);
  await writeFile(join(directory,'viewer.html'),`<!doctype html><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>Open Zuse cursor demo</title><script>location.replace(${JSON.stringify(link)})</script>`,{mode:0o600});
  await writeCredential(join(directory,'agent.json'),{...host,token:(await desktopCall(host,'grant',{subject:'benchmark-agent',scopes:['observe','viewer-read','presence','input-control'],ttlMs:3600000}) as any).token});
  await writeFile(join(directory,'process.json'),JSON.stringify({pid:process.pid,xephyr:xephyr.pid,scene:scene.pid,display,
    endpoint:host.endpoint,viewerFile:join(directory,'viewer.html'),scripted:true}),{mode:0o600});
  let owner=0,lease=(await desktopCall(agents[0]!.credential,'acquire',{participantId:agents[0]!.id}) as any).id;
  let tick=0,busy=false;
  timer=setInterval(async()=>{
    if(busy)return;busy=true;
    try {
      tick++;
      for(let i=0;i<agents.length;i++) {
        const agent=agents[i]!,angle=tick/22+i*Math.PI;
        await desktopCall(agent.credential,'presence.update',{participantId:agent.id,
          cursor:{target:{kind:'display'},x:0.5+0.27*Math.cos(angle),y:0.5+0.25*Math.sin(angle)}});
      }
      if(tick%40===0) {
        await desktopCall(agents[owner]!.credential,'release',{leaseId:lease});
        owner=1-owner;
        lease=(await desktopCall(agents[owner]!.credential,'acquire',{participantId:agents[owner]!.id}) as any).id;
      } else if(tick%20===0)await desktopCall(agents[owner]!.credential,'renew',{leaseId:lease});
    }catch(error){console.error(error instanceof Error?error.message:'Presence demo stopped');await close();}
    finally{busy=false;}
  },200);
  console.log(JSON.stringify({viewerFile:join(directory,'viewer.html'),display,scripted:true,
    message:'Real broker and lease handoff; scripted cursor positions; no OS input.'}));
}catch(error){console.error(error);await close();}
