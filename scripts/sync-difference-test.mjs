import { createFixture } from './sftp-fixture.mjs';
import fs from 'node:fs';
import path from 'node:path';
import {fixtureDirectory,runFixtureTest} from './native-test-process.mjs';

const output = fixtureDirectory('sync-difference');
let disconnected = false;
const readCalls = new Map();
const fixture = await createFixture(output, {
  beforeStat(op, p) {
    if (p==='/difference-real-link') {
      const link=path.join(fixture.remote,'difference-real-link/link');
      if (!fs.existsSync(link)) {
        fs.writeFileSync(path.join(fixture.remote,'other/link-sentinel.txt'),'generated out-of-selected-root sentinel');
        fs.symlinkSync(path.join(fixture.remote,'other'),link,'junction');
      }
    }
    if (p.endsWith('/trigger.txt') && !disconnected && fs.existsSync(path.join(output, 'inject-disconnect'))) {
      disconnected = true; return 4;
    }
    if (p.endsWith('/difference-mutated/orphan.txt')) fs.writeFileSync(path.join(output,'remote/difference-mutated/orphan.txt'),'generated remote mutation after snapshot');
    if (p.endsWith('/difference-root-race/orphan.txt')) {
      const local = path.join(output,'difference-root-race');
      if (fs.existsSync(local)) fs.renameSync(local,local+'-original');
      fs.mkdirSync(local,{recursive:true});
    }
  },
  // Compatible sync does not issue the old per-target STAT. Inject at the
  // actual OPEN/WRITE boundary so failure/cancel assertions still exercise I/O.
  beforeOpen(p) {
    if (p.endsWith('/trigger.txt') && !disconnected && fs.existsSync(path.join(output,'inject-disconnect'))) {
      disconnected=true; throw Error('generated upload OPEN failure');
    }
  },
  beforeWrite(p) {
    if (p.endsWith('/cancel.txt') && fs.existsSync(path.join(output,'hold-stop-transfer'))) {
      fs.writeFileSync(path.join(output,'stop-transfer-observed'),'generated held WRITE');
      return new Promise(resolve=>setTimeout(()=>resolve(4),3000));
    }
  },
  beforeReadDir(p) {
    if (p && path.basename(p)==='stop-summary') {
      fs.writeFileSync(path.join(output,'queued-stop-observed'),'generated held initial inventory');
      return new Promise(resolve=>setTimeout(()=>resolve(4),3000));
    }
    if(p&&path.basename(p)==='difference-root-race'){const local=path.join(output,'difference-root-race');if(!fs.existsSync(local+'-original')){fs.renameSync(local,local+'-original');fs.mkdirSync(local);}}
    if (p && path.basename(p)==='difference-stop-inventory') {
      fs.writeFileSync(path.join(output,'inventory-stop-observed'),'generated');
      return new Promise(resolve=>setTimeout(()=>resolve(4),3000));
    }
    if (p && path.basename(p) === 'denied') return 3;
    if (p && path.basename(p) === 'difference-partial') {
      const count = (readCalls.get(p)||0)+1; readCalls.set(p,count);
      if (count > 1) return 4;
    }
  },
  mapReadDir(p,names) {
    if (path.basename(p) === 'deep-listing') {
      return names.flatMap(name => Array.from({length: 20}, (_, i) => ({
        ...name, filename: name.filename.replace('.tmp', '-virtual-resource-' + i + '.tmp')
      })));
    }
    if (path.basename(p) === 'difference-ambiguous-inventory') {
      names.push(...names.map(name => ({...name, filename: name.filename.toUpperCase()})));
    }
    if(path.basename(p)==='difference-mutated'&&names.some(n=>n.filename==='orphan.txt')){fs.writeFileSync(path.join(p,'orphan.txt'),'generated remote mutation after checklist metadata');fs.writeFileSync(path.join(output,'mutated-listing-observed'),'generated');}
    if (path.basename(p)==='difference-unsupported') {
      for (const name of names) if (name.filename === 'link.txt') name.attrs.mode = 0o120777;
      names.push({filename:'CON.txt',longname:'',attrs:{mode:0o100644,size:7,atime:1700000000,mtime:1700000000}});
      names.push({filename:'bad:stream',longname:'',attrs:{mode:0o100644,size:7,atime:1700000000,mtime:1700000000}});
    }
    return names;
  },
  beforeSetStat(op,p) {
    if (p.includes('difference-timestamp-refused')) return 8;
    if (p.includes('difference-timestamp-lying')) return 0;
  },
  beforeRmdir(p, local) {
    if (p.endsWith('/race-child')) fs.writeFileSync(path.join(local, 'concurrent.txt'), 'generated concurrent child');
    if (p.endsWith('/uncertain')) { fs.rmdirSync(local); return 4; }
  },
});
const manifest = path.join(output, 'generated-fixture.json');
fs.writeFileSync(manifest, JSON.stringify({ root: output, remote: fixture.remote,
  port: fixture.port, key: fixture.ppk3, passphrase: fixture.passphrase, fingerprint: fixture.fingerprint }));
try {
  const filter = process.argv[2] || 'sync_difference_generated_localhost';
  if (!['sync_difference_generated_localhost', 'sync_difference_generated_localhost_deep_inventory', 'directory_deletion_generated_localhost'].includes(filter)) throw Error('Unsupported generated-only test filter');
  const code = await runFixtureTest(filter, {NEARLY_DIRECTORY_FIXTURE: manifest}, output);
  const paths=fixture.requestPaths;
  if (paths.some(entry=>entry.operation==='OPENDIR' && entry.path.startsWith('/difference-shallow/'))) throw Error('Recursive-OFF must not inventory nested remote directories');
  if (paths.some(entry=>entry.operation==='OPENDIR' && entry.path.startsWith('/difference-real-link/link'))) throw Error('Remote symlink must never be traversed');
  if (paths.some(entry=>['REMOVE','RMDIR'].includes(entry.operation) && /CON\.txt|bad:stream|link\.txt/.test(entry.path))) throw Error('Unsupported remote entries must never receive a delete request');
  fs.writeFileSync(path.join(output, 'result.json'), JSON.stringify({ code, requests: fixture.requestCounts, paths }, null, 2));
  process.exitCode = code ?? 1;
  console.log('Generated fixture results:', output);
} finally { await fixture.close(); }
