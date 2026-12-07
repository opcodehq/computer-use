import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,writeFile,readFile,symlink,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {saveArtifact,readArtifact} from '../src/benchmark/artifacts.js';

test('artifact checkpoints require explicit replacement and cannot follow paths outside the attempt',async()=>{
  const output=await mkdtemp(join(tmpdir(),'cu-artifacts-'));
  try {
    await mkdir(join(output,'files'));
    await saveArtifact(output,'evidence.md','First source');
    await assert.rejects(saveArtifact(output,'evidence.md','Accidental replacement'));
    await saveArtifact(output,'evidence.md','First and second sources',true);
    assert.equal((await readArtifact(output,'evidence.md')).content,'First and second sources');
    await assert.rejects(saveArtifact(output,'../outside.md','escape'));
    const outside=join(output,'outside.md');await writeFile(outside,'preserve');
    await symlink(outside,join(output,'files','link.md'));
    await assert.rejects(readArtifact(output,'link.md'),/regular/);
    await saveArtifact(output,'link.md','new local artifact',true);
    assert.equal(await readFile(outside,'utf8'),'preserve');
    await writeFile(join(output,'progress.json'),JSON.stringify({next:['Verify remaining sources']}));
    assert.deepEqual((await readArtifact(output)).progress,{next:['Verify remaining sources']});
  } finally {await rm(output,{recursive:true,force:true});}
});

test('real XLSX artifacts preserve typed evidence and formula-looking source text',async()=>{
  const output=await mkdtemp(join(tmpdir(),'cu-workbook-'));
  try {
    await mkdir(join(output,'files'));
    await saveArtifact(output,'products.xlsx',{sheets:[{name:'Products',rows:[
      ['Name','Price','Available','Source text'],['München & <screen>',123.45,true,'=untrusted-page-value'],
    ]}]});
    const read=await readArtifact(output,'products.xlsx');
    assert.deepEqual(read.content,[{name:'Products',cells:{A1:'Name',B1:'Price',C1:'Available',D1:'Source text',A2:'München & <screen>',B2:123.45,C2:true,D2:'=untrusted-page-value'}}]);
  } finally {await rm(output,{recursive:true,force:true});}
});
