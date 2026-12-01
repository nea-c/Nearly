// Generated localhost fixtures only. No saved profile or real remote endpoint.
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createFixture} from './sftp-fixture.mjs';
import {fixtureDirectory,runFixtureTest,Processes} from './native-test-process.mjs';
const filter='remote_operation_tests::remote_copy_tree_metadata_fixture';
const prohibited='cleanup_reparse_candidate_parent_is_refused_without_touching_external_files';
const context=JSON.parse(fs.readFileSync(process.env.NEARLY_NATIVE_TEST_MANIFEST,'utf8'));
const processes=new Processes();
const listed=await processes.run(context.mainExecutable,[filter,'--ignored','--list','--format','terse','--skip',prohibited],{cwd:context.cwd,env:{...process.env,...context.env},capture:true});
assert.ok(listed.includes(filter+': test'));
assert.ok(!listed.includes(prohibited));
assert.equal(listed.split(/\r?\n/).filter(line=>line.endsWith(': test')).length,1,'The focused filter selects exactly this generated fixture');
const results=[];
for(const mode of (process.env.NEARLY_COPY_TREE_MODES?.split(',')??['fstat-denied','complete','no-mtime','missing-type','missing-size','missing-lookup-fails','root-lstat-denied','target-parent-type-missing','symlink','unknown-type-link','special','listing-fails','target-race','opened-size-change','opened-size-shrink','server-growth','server-shrink','server-stale-large-hint','missing-handle-type','missing-handle-size','unsupported-fstat','limit-read','limit-write','limit-packet'])) {
  const out=fixtureDirectory('copy-tree-'+mode);
  const pending=new Set();let peak=0,reads=0,writes=0,maxRead=0,maxWrite=0;
  const readLimit=mode==='limit-read'?4093:32768;
  const writeLimit=mode==='limit-write'?4091:32768;
  const packetLimit=mode==='limit-packet'?1024:1048576;
  const f=await createFixture(out,{
    holdLargeWrites:false,responseDelayMs:2,copyData:mode.startsWith("server-"),
    advertisedOpenHandles:mode.startsWith('limit-')?8:undefined,
    advertisedReadLength:readLimit,advertisedWriteLength:writeLimit,advertisedPacketLength:packetLimit,
    beforeFstat(){if(mode==='unsupported-fstat')return 8;if(mode==='fstat-denied')return 3;},
    mapFstat(_p,a){const attrs={...a};if(mode==='missing-handle-type')delete attrs.mode;if(mode==='missing-handle-size')delete attrs.size;return attrs;},
    beforeStat(_op,p){ if(mode==='missing-lookup-fails'&&p.endsWith('/file0')||mode==='root-lstat-denied'&&p==='/bench/source')return 3; },
    mapStat(p,attrs){if(mode==='target-parent-type-missing'&&p==='/bench')delete attrs.mode;return attrs;},
    mapReadLink(p){if(mode==='unknown-type-link'&&p.endsWith('/file0'))return '/elsewhere';},
    beforeReadDir(p){ if(mode==='listing-fails'&&p.endsWith('nested'))return 4; },
    mapReadDir(_p,entries){return entries.map(entry=>{
      const attrs={...entry.attrs};
      if(mode==='no-mtime')delete attrs.mtime;
      if(mode==='missing-type')delete attrs.mode;
      if(mode==='missing-size'&&entry.filename.startsWith('file'))delete attrs.size;
      if(mode==='missing-lookup-fails'&&entry.filename==='file0')delete attrs.size;
      if(mode==='unknown-type-link'&&entry.filename==='file0')delete attrs.mode;
      if(mode==='server-stale-large-hint'&&entry.filename==='file0')attrs.size=8*1024*1024;
      if(mode==='symlink'&&entry.filename==='file0')attrs.mode=0o120777;
      if(mode==='special'&&entry.filename==='file0')attrs.mode=0o010644;
      return {...entry,attrs};
    });},
    beforeOpen(p,flags){
      if(p==='/bench/source/nested/file0'&&(flags&1)){
        const file=path.join(out,'remote/bench/source/nested/file0');
        if(['opened-size-change','server-growth'].includes(mode))fs.appendFileSync(file,Buffer.from([90]));
        if(['opened-size-shrink','server-shrink'].includes(mode))fs.truncateSync(file,33);
      }
      if(mode==='target-race'&&p==='/bench/copy/nested/file0'&&(flags&2))fs.writeFileSync(path.join(out,'remote/bench/copy/nested/file0'),'race sentinel');
    },
    beforeRead(_p,_offset,len){reads++;maxRead=Math.max(maxRead,len);if(mode==='limit-read'&&len>readLimit||mode==='limit-packet'&&len+13>packetLimit)return 4;},
    beforeWrite(_p,_offset,data){writes++;maxWrite=Math.max(maxWrite,data.length);if(mode==='limit-write'&&data.length>writeLimit||mode==='limit-packet'&&data.length+29>packetLimit)return 4;},
    observeRequest(op,id,connection){if(op==='READ'||op==='WRITE'){pending.add(connection+':'+id);peak=Math.max(peak,pending.size);}},
    observeResponse(data,connection){if(data.length>=9)pending.delete(connection+':'+data.readUInt32BE(5));},
  });
  try {
    const manifest=path.join(out,'fixture.json');
    fs.writeFileSync(manifest,JSON.stringify({generatedOnly:true,mode,remote:f.remote,port:f.port,key:f.ppk3,passphrase:f.passphrase,fingerprint:f.fingerprint}));
    assert.equal(await runFixtureTest(filter,{NEARLY_COPY_TREE_FIXTURE:manifest},out),0,mode);
    if(mode!=='target-parent-type-missing')assert.equal(f.requestCounts.LSTAT,3,'Only the two ancestors and selected root need LSTAT');
    assert.equal(f.requestCounts.FSTAT??0,0,'No per-source handle metadata needed');
    if(mode==='missing-type')assert.equal(f.requestCounts.READLINK,14,'Resolve only entries with missing type');
    if(mode==='root-lstat-denied')assert.equal(f.requestCounts.READLINK,1);
    if(['symlink','unknown-type-link','special','listing-fails','target-parent-type-missing'].includes(mode))assert.equal(f.requestCounts.OPEN??0,0,'Invalid inventory does not open destinations');
    if(['server-growth','server-shrink'].includes(mode))assert.equal(f.requestCounts.READ??0,0,'Server-side copy to actual EOF stays on the server');
    if(mode==='server-stale-large-hint')assert.equal(f.requestCounts.FSETSTAT,1,'A definitive short server-copy ranges resets only its exclusive output range');
    assert.ok(peak<=32,'The aggregate copy request window remains bounded despite smaller chunks');
    if(mode==='limit-read')assert.ok(maxRead<=readLimit);
    if(mode==='limit-write')assert.ok(maxWrite<=writeLimit);
    if(mode==='limit-packet'){assert.ok(maxRead+13<=packetLimit);assert.ok(maxWrite+29<=packetLimit);}
    results.push({mode,requests:f.requestCounts,peakTransfers:peak,reads,writes,maxRead,maxWrite});
  } finally { await f.close(); }
}
fs.writeFileSync('test-results/remote-copy-tree-results.json',JSON.stringify({excluded:prohibited,filter,results},null,2));
console.log(JSON.stringify(results,null,2));
