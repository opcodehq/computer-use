import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,writeFile,readFile,readdir,rename,link,rm,lstat} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const execute=promisify(execFile);
const workbookHelper=fileURLToPath(new URL('../../benchmarks/workbook.py',import.meta.url));
const validName=/^[-a-zA-Z0-9_]+\.(txt|csv|json|md|xlsx)$/;
export async function extractWorkbook(path:string) {
  const result=await execute(process.env.CU_BENCH_PYTHON??'python3',[workbookHelper,'extract',path],{timeout:20000,maxBuffer:4_000_000});
  return JSON.parse(result.stdout);
}
export async function saveArtifact(output:string,name:string,content:unknown,overwrite=false) {
  if(!validName.test(name))throw new Error('Use a plain artifact filename ending in txt, csv, json, md or xlsx.');
  const directory=await mkdtemp(join(output,'.artifact-'));
  try {
    const temporary=join(directory,'output');
    if(name.endsWith('.xlsx')) {
      const encoded=JSON.stringify(content);
      if(Buffer.byteLength(encoded)>2_000_000)throw new Error('Workbook source exceeds 2 MB.');
      const source=join(directory,'source.json');await writeFile(source,encoded,{mode:0o600});
      await execute(process.env.CU_BENCH_PYTHON??'python3',[workbookHelper,'write',source,temporary],{timeout:20000,maxBuffer:10000});
    } else {
      if(typeof content!=='string'||Buffer.byteLength(content)>2_000_000)throw new Error('Text artifact exceeds 2 MB.');
      await writeFile(temporary,content,{mode:0o600});
    }
    const destination=join(output,'files',name);
    if(overwrite)await rename(temporary,destination);
    else await link(temporary,destination);
    return {saved:name};
  } finally {await rm(directory,{recursive:true,force:true});}
}
export function readArtifact(output:string):Promise<{files:string[];progress?:unknown}>;
export function readArtifact(output:string,name:string):Promise<{name:string;content:any}>;
export async function readArtifact(output:string,name?:string) {
  if(!name){
    const files=(await readdir(join(output,'files'))).filter(n=>validName.test(n));
    const progress=join(output,'progress.json');
    const info=await lstat(progress).catch(error=>{if(error.code==='ENOENT')return undefined;throw error;});
    if(info&&(!info.isFile()||info.size>2_000_000))throw new Error('Progress must be a bounded regular file.');
    return {files,...(info?{progress:JSON.parse(await readFile(progress,'utf8'))}:{})};
  }
  if(!validName.test(name))throw new Error('Invalid artifact filename.');
  const path=join(output,'files',name),info=await lstat(path);
  if(!info.isFile()||info.size>3_000_000)throw new Error('Artifact must be a bounded regular file.');
  return {name,content:name.endsWith('.xlsx')?await extractWorkbook(path):await readFile(path,'utf8')};
}
