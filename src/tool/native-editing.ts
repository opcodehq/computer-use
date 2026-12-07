import { realpath, stat } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';

const target = {app:{type:'string'},snapshotId:{type:'string'},ref:{type:'string'}};
const tool = (name:string, description:string, fields:Record<string,unknown>, required:string[]) => ({
  name,description,inputSchema:{type:'object',properties:{...target,...fields},
    required:['app','snapshotId','ref',...required],additionalProperties:false},
});
export const nativeEditingTools = [
  tool('desktop_select_text','Select an exact UTF-16 range in a fresh observed text control. No keyboard or clipboard fallback.',
    {start:{type:'integer',minimum:0},length:{type:'integer',minimum:0}},['start','length']),
  tool('desktop_scroll','Scroll an exact observed control by one advertised accessibility page action. Inspect the resulting viewport; no physical pointer fallback.',
    {direction:{enum:['up','down','left','right']}},['direction']),
  tool('desktop_menu','Open or press an exact observed menu control through accessibility without app activation. Observe its items afterward.',{},[]),
  tool('desktop_paste','Paste text, a workspace image or file into a fresh focused editor. Exactly one payload; preserves bounded clipboard data, never overwrites a newer human copy. Verify the attachment.',
    {text:{type:'string',maxLength:8000},imagePath:{type:'string'},filePath:{type:'string'}},[]),
];

/** Resolve in the execution host's workspace, before touching the clipboard. */
export async function pastePayload(input:Record<string,unknown>, root=process.env.CU_WORKSPACE_ROOT ?? process.cwd()) {
  const keys=['text','imagePath','filePath'].filter(k=>input[k]!==undefined);
  if(keys.length!==1)throw new Error('Paste requires exactly one of text, imagePath or filePath.');
  const key=keys[0]!,value=input[key];
  if(typeof value!=='string')throw new Error('Paste payload must be a string.');
  if(key==='text') {
    if(!value.length||value.length>8000)throw new Error('Paste text requires 1–8000 characters.');
    return {text:value};
  }
  if(!isAbsolute(value))throw new Error('Paste requires an absolute workspace path.');
  const [base,path]=await Promise.all([realpath(root),realpath(value)]);
  const child=relative(base,path);
  if(child==='..'||child.startsWith(`..${sep}`)||isAbsolute(child))throw new Error('Paste path is outside the workspace.');
  const info=await stat(path);
  if(!info.isFile()||info.size>8*1024*1024)throw new Error('Paste requires a regular workspace file no larger than 8 MiB.');
  return {[key]:path};
}
