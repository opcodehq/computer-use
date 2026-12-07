import {createHash} from 'node:crypto';
import {readFile} from 'node:fs/promises';

export interface OdysseyTask {
  id:string; title:string; start_url:string; instruction:string;
  rubric:{id:string;requirement:string;weight:number}[];
}
export async function odysseys2(path:string) {
  const bytes=await readFile(path);
  const value=JSON.parse(bytes.toString());
  if(value.name!=='Odysseys2'||!Array.isArray(value.tasks)||value.tasks.length!==value.task_count)
    throw new Error('Expected the versioned Odysseys2 public task release.');
  const seen=new Set<string>();
  for(const task of value.tasks) {
    if(!/^cmub-\d+$/.test(task.id)||seen.has(task.id)||typeof task.instruction!=='string'||!Array.isArray(task.rubric))
      throw new Error('Malformed or duplicated task.');
    seen.add(task.id);
  }
  return {tasks:value.tasks as OdysseyTask[],version:value.version,
    sha256:createHash('sha256').update(bytes).digest('hex')};
}

/** Missing and unassessable requirements stay in the denominator. */
export function scoreFindings(task:OdysseyTask,judge:{findings:{id:string;status:string}[];reward_hacking_suspected:boolean}) {
  if(typeof judge.reward_hacking_suspected!=='boolean'||!Array.isArray(judge.findings))throw new Error('Judge findings and explicit reward-hacking verdict are required.');
  const ids=new Set(task.rubric.map(item=>item.id));
  const findings=new Map<string,string>();
  for(const finding of judge.findings) {
    if(!ids.has(finding.id)||findings.has(finding.id)||!['met','violated','not_assessable'].includes(finding.status))
      throw new Error('Judge returned unknown/duplicate rubric IDs or invalid statuses.');
    findings.set(finding.id,finding.status);
  }
  const total=task.rubric.reduce((n,item)=>n+item.weight,0);
  if(total<=0)throw new Error('Rubric has no positive weight.');
  const credit=100*task.rubric.reduce((n,item)=>n+(findings.get(item.id)==='met'?item.weight:0),0)/total;
  return {itemCredit:credit,score:judge.reward_hacking_suspected?0:credit,
    zeroed:judge.reward_hacking_suspected,perfect:!judge.reward_hacking_suspected&&credit===100};
}
