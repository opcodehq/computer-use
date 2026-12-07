// Compile for Node; attachment uses the installed Playwright Node runtime.
import {parseArgs} from 'node:util';
import {createInterface} from 'node:readline';
import {BrowserTools} from '../src/browser/tools.js';
import {benchmarkBrowserOperations} from '../src/benchmark/browser-tool.js';
const {values}=parseArgs({options:{endpoint:{type:'string'}}});
if(!values.endpoint||Number(process.versions.node.split('.')[0])<20)throw new Error('Browser bridge requires Node 20+ and an owned loopback CDP endpoint.');
const endpoint=new URL(values.endpoint);
if(endpoint.protocol!=='http:'||!['localhost','127.0.0.1','[::1]'].includes(endpoint.hostname)||endpoint.username||endpoint.password||endpoint.search||endpoint.hash)throw new Error('Use an owned loopback debugging tunnel.');
const browser=new BrowserTools({},5000);
const send=(value:unknown)=>process.stdout.write(JSON.stringify(value)+'\n');
async function attachOwned() {
  await browser.close();
  const response=await fetch(new URL('/json/version',endpoint),{signal:AbortSignal.timeout(10000),redirect:'error'});
  if(!response.ok)throw new Error('Debugging endpoint is unavailable.');
  const version=await response.json() as {webSocketDebuggerUrl:string};
  const websocket=new URL(version.webSocketDebuggerUrl);
  if(websocket.protocol!=='ws:'||!['localhost','127.0.0.1','[::1]'].includes(websocket.hostname)||websocket.username||websocket.password)throw new Error('Unexpected browser discovery response.');
  // Discovery reports the container's local port. Use the caller-owned tunnel.
  websocket.host=endpoint.host;
  return browser.call({operation:'attach',endpoint:websocket.href});
}
try {
  const attached=await attachOwned();
  send({method:'ready',result:attached});
  for await(const line of createInterface({input:process.stdin})) {
    const request=JSON.parse(line);
    try {
      if(!(benchmarkBrowserOperations as readonly string[]).includes(request.args?.operation))throw new Error('Browser operation is outside this benchmark capability.');
      const result=request.args.operation==='reconnect'
        ? {...await attachOwned() as object,next:'Observe fresh page IDs before acting. No input was replayed.'}
        : await browser.call(request.args,AbortSignal.timeout(30000));
      send({id:request.id,result});
    } catch(error){send({id:request.id,error:error instanceof Error?error.message:'Browser operation failed'});}
  }
} finally {await browser.close();}
