import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {createFixture} from './sftp-fixture.mjs';
import {fixtureDirectory,runFixtureTest} from './native-test-process.mjs';
for(const mode of ['complete','missing','symlink','ancestor','no-mtime']) {
 const out=fixtureDirectory('download-inventory-'+mode);
 const fixture=await createFixture(out,{mapStat(p,a){if(mode==='no-mtime'){const {mtime,...attrs}=a;return attrs;}return mode==='ancestor'&&p==='/bench'?{...a,mode:0o120777}:a;},mapReadDir(p,entries){return entries.map(e=>{if(mode==='no-mtime'){const {mtime,...attrs}=e.attrs;return {...e,attrs};}return mode==='missing'?{...e,attrs:{}}:mode==='symlink'&&e.filename==='f0'?{...e,attrs:{...e.attrs,mode:0o120777}}:e;});}});
 try {
  for(const dir of ['bench/data','bench/dimensions/nested'])fs.mkdirSync(path.join(fixture.remote,dir),{recursive:true});
  for(let i=0;i<100;i++)fs.writeFileSync(path.join(fixture.remote,i<50?'bench/data':'bench/dimensions/nested','f'+i),'test');
  const manifest=path.join(out,'fixture.json');fs.writeFileSync(manifest,JSON.stringify({generatedOnly:true,root:out,remote:fixture.remote,port:fixture.port,key:fixture.ppk3,passphrase:fixture.passphrase,fingerprint:fixture.fingerprint,mode}));
  assert.equal(await runFixtureTest('generated_download_inventory_roundtrips',{NEARLY_TRANSFER_FIXTURE:manifest},out),0);
  if(mode==='complete'||mode==='no-mtime')assert.equal(fixture.requestCounts.LSTAT,4,'Only common ancestors and selected roots require LSTAT, not listed descendants');
  if(mode==='missing')assert.equal(fixture.requestCounts.LSTAT,105,'Missing listing attributes fall back only at the affected entries');
  assert.equal(fixture.requestCounts.READ??0,0);assert.equal(fixture.requestCounts.WRITE??0,0);
  console.log(JSON.stringify({mode,requests:fixture.requestCounts}));
 }finally{await fixture.close();}
}
// Model aliases on the loopback SFTP server: no Windows symlink privilege needed.
{
 const out=fixtureDirectory("download-symlink-resolution");
 const targets={"/bench/data/file-alias.txt":"/bench/target/file.txt", "/bench/data/dir-alias":"/bench/target", "/bench/target/back-link":"/bench/data"};
 const knownLinks=new Set([...Object.keys(targets),"/bench/data/broken.txt"]);
 const linkAttrs=a=>({...a,mode:0o120777});
 const fixture=await createFixture(out,{
  mapStat(p,a){return knownLinks.has(p)?linkAttrs(a):a;},
  mapReadDir(p,entries){return entries.map(e=>knownLinks.has("/"+path.relative(fixture.remote,path.join(p,e.filename)).split(path.sep).join("/"))?{...e,attrs:linkAttrs(e.attrs)}:e);},
  mapRealpath(p,canonical){if(p==="/bench/data/broken.txt")throw Error("missing link target");return targets[p]??canonical;}
 });
 try {
  for(const folder of ["bench/data","bench/target"])fs.mkdirSync(path.join(fixture.remote,folder),{recursive:true});
  for(const name of knownLinks)fs.writeFileSync(path.join(fixture.remote,name.slice(1)),"mock symlink inode");
  fs.writeFileSync(path.join(fixture.remote,"bench/target/file.txt"),"linked payload");
  fs.writeFileSync(path.join(fixture.remote,"bench/data/ordinary.txt"),"ordinary payload");
  const manifest=path.join(out,"fixture.json");fs.writeFileSync(manifest,JSON.stringify({generatedOnly:true,root:out,remote:fixture.remote,port:fixture.port,key:fixture.ppk3,passphrase:fixture.passphrase,fingerprint:fixture.fingerprint,mode:"links"}));
  assert.equal(await runFixtureTest("generated_download_inventory_roundtrips",{NEARLY_TRANSFER_FIXTURE:manifest},out),0);
  assert.equal(fixture.requestCounts.WRITE??0,0);
  console.log(JSON.stringify({mode:"link-resolution",requests:fixture.requestCounts}));
 }finally{await fixture.close();}
}

// Exercise the real RemoteReader too: READDIR owner fields are optional in SFTP.
{
 const out=fixtureDirectory('download-listed-owner');
 const fixture=await createFixture(out,{mapReadDir(_p,entries){return entries.map(e=>{const {uid,gid,...attrs}=e.attrs;return {...e,attrs};});}});
 try {
  const manifest=path.join(out,'fixture.json');
  fs.writeFileSync(manifest,JSON.stringify({generatedOnly:true,root:out,remote:fixture.remote,port:fixture.port,key:fixture.ppk3,passphrase:fixture.passphrase,fingerprint:fixture.fingerprint}));
  assert.equal(await runFixtureTest('generated_transfer_virtual_remote_streams_and_explicit_release',{NEARLY_TRANSFER_FIXTURE:manifest},out),0);
  console.log(JSON.stringify({mode:'stream-without-listed-owner',requests:fixture.requestCounts}));
 }finally{await fixture.close();}
}

// Exercise the resolved target through Windows COM, retaining the alias descriptor.
{
 const out=fixtureDirectory("download-linked-stream");
 const alias="/virtual-source/one.txt",target="/target.txt";
 const fixture=await createFixture(out,{
  mapReadDir(p,entries){return path.basename(p)==="virtual-source"?entries.map(e=>e.filename==="one.txt"?{...e,attrs:{...e.attrs,mode:0o120777}}:e):entries;},
  mapRealpath(p,canonical){return p===alias?target:canonical;},
  beforeOpen(p){if(p===alias)throw Error("Test link must be opened through canonical path");}
 });
 try {
  fs.writeFileSync(path.join(fixture.remote,"target.txt"),"virtual actual remote bytes");
  const manifest=path.join(out,"fixture.json");
  fs.writeFileSync(manifest,JSON.stringify({generatedOnly:true,root:out,remote:fixture.remote,port:fixture.port,key:fixture.ppk3,passphrase:fixture.passphrase,fingerprint:fixture.fingerprint}));
  assert.equal(await runFixtureTest("generated_transfer_virtual_remote_streams_and_explicit_release",{NEARLY_TRANSFER_FIXTURE:manifest},out),0);
  assert.ok(fixture.requestPaths.some(r=>r.operation==="OPEN"&&r.path===target));
  assert.ok(!fixture.requestPaths.some(r=>r.operation==="OPEN"&&r.path===alias));
  console.log(JSON.stringify({mode:"link-stream",requests:fixture.requestCounts}));
 }finally{await fixture.close();}
}

// Portable READ sizing and ordered read-ahead through the real Windows IStream
// without opening or controlling a desktop window.
for(const mode of ['strict-read-cap','strict-packet-cap','no-advertised-limits','short-read','mtime-changed','fstat-denied','fstat-omitted']) {
 const out=fixtureDirectory('download-stream-'+mode), pending=new Set();
 let maxPending=0, largestRead=0;
 const fixture=await createFixture(out,{
  advertisedOpenHandles:mode==='no-advertised-limits'?undefined:16,
  advertisedReadLength:mode==='strict-packet-cap'?65536:32768,
  advertisedPacketLength:mode==='strict-packet-cap'?32781:1048576,
  maxReadLength:mode==='short-read'?8192:32768,
  beforeFstat(){if(mode==='fstat-denied')return 3;},
  mapFstat(_p,attrs){return mode==='fstat-omitted'?{}:attrs;},
  mapReadDir(_dir, entries) {
   if(mode!=='mtime-changed')return entries;
   return entries.map(entry=>entry.filename==='one.txt'
    ? {...entry,attrs:{...entry.attrs,mtime:entry.attrs.mtime-1}} : entry);
  },
  responseDelayMs:5,
  beforeRead(_source,_offset,length) {
   largestRead=Math.max(largestRead,length);
   return length>32768?4:undefined;
  },
  observeRequest(operation,id,connection) {
   if(operation==='READ') {
    pending.add(connection+':'+id);
    maxPending=Math.max(maxPending,pending.size);
   }
  },
  observeResponse(packet,connection) {
   if(packet.length>=9)pending.delete(connection+':'+packet.readUInt32BE(5));
  }
 });
 try {
  const manifest=path.join(out,'fixture.json');
  fs.writeFileSync(manifest,JSON.stringify({generatedOnly:true,root:out,remote:fixture.remote,port:fixture.port,key:fixture.ppk3,passphrase:fixture.passphrase,fingerprint:fixture.fingerprint,streamBytes:262173}));
  assert.equal(await runFixtureTest('generated_transfer_virtual_remote_streams_and_explicit_release',{NEARLY_TRANSFER_FIXTURE:manifest},out),0);
  assert.equal(largestRead,32768,'Respect the negotiated READ size');
  assert.equal(maxPending,4,'Keep four reads in flight without a larger request burst');
  assert.equal(pending.size,0,'Every admitted READ settled');
  console.log(JSON.stringify({mode,largestRead,maxPending,requests:fixture.requestCounts}));
 }finally{await fixture.close();}
}
