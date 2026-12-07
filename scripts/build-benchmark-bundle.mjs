import {execFileSync} from 'node:child_process';
import {mkdir, readFile, writeFile, link, rm} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';

if(process.platform!=='linux')throw new Error('The Cua container bundle must be built on Linux.');
if(!process.argv[2])throw new Error('Supply a new output directory.');
const directory=resolve(process.argv[2]);
await mkdir(directory,{recursive:false,mode:0o700});
const flags=execFileSync('pkg-config',['--cflags','--libs','x11','xtst'],{encoding:'utf8'}).trim().split(/\s+/);
execFileSync('cc',['-O2','-Wall','native/linux/x11.c',...flags,'-o',resolve(directory,'cu-x11')],{stdio:'inherit'});
execFileSync('bun',['build','--compile','src/desktop/cli.ts','--outfile',resolve(directory,'cu-desktop')],{stdio:'inherit'});
const archive=directory+'.tar.gz';
const pending=resolve(directory,'bundle.partial.tar.gz');
await writeFile(pending,'',{flag:'wx',mode:0o600});
execFileSync('tar',['--use-compress-program=gzip -1','-cf',pending,'-C',directory,'cu-desktop','cu-x11'],{stdio:'inherit'});
const digest=createHash('sha256').update(await readFile(pending)).digest('hex');
await link(pending,archive); // Publish only complete archives, refusing replacement.
await rm(pending);
await writeFile(archive+'.sha256',digest+'\n',{flag:'wx',mode:0o600});
console.log(archive);
