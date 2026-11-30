// Usage: node bench/paired-gate.mjs <paired-directory> [paired-directory ...]
// Pass complete repeats only. Do not silently discard failures or missing usage.
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
const sum = (rs, fn) => rs.reduce((n,r)=>n+fn(r),0);
export function compare(runs, tariff = 'offpeak') {
  if (!['offpeak', 'peak'].includes(tariff)) throw Error('Unknown DeepSeek Flash tariff');
  const rateMultiplier = tariff === 'peak' ? 2 : 1;
  if (!runs.length) throw Error('No paired runs');
  const expected = runs[0];
  const instanceIds = r=>[...new Set(r.rows.map(x=>x.id))].sort();
  const rows = [], signatures = new Map();
  for (const [i,run] of runs.entries()) {
    for(const key of ['model','effort','maxTokens','maxTurns','timeout','dshVersion'])
      if(run[key]!==expected[key]) throw Error('Different '+key);
    for(const [file,hash] of Object.entries(expected.hashes)) if(run.hashes[file]!==hash) throw Error('Different code: '+file);
    const ids = instanceIds(run);
    if (!ids.length || JSON.stringify(ids)!==JSON.stringify(instanceIds(expected))) throw Error('Different task set');
    if (run.rows.length!==ids.length*2) throw Error('Unpaired task');
    for (const id of ids) for (const arm of ['jys','dsh']) {
      const matches = run.rows.filter(r=>r.id===id && r.arm===arm);
      if(matches.length!==1) throw Error('Unpaired '+id);
      const r=matches[0], sig=JSON.stringify([r.commit,r.promptSha256]);
      if (!r.commit || !r.promptSha256 || (signatures.has(id) && signatures.get(id)!==sig)) throw Error('Different task inputs: '+id);
      signatures.set(id,sig);
      if (typeof r.grade?.resolved!=='boolean' || typeof r.grade.f2pPassed!=='number' || typeof r.grade.p2pFailed!=='number' || !r.calls.length || r.calls.some(c=>c.status!==200 || !c.usageReported || c.error)) throw Error('Incomplete grade/usage: '+id+' '+arm);
      const u = Object.fromEntries(['uncached','read','write','output'].map(k=>[k,sum(r.calls,c=>c.usage[k])]));
      if(Object.entries(u).some(([k,v])=>!Number.isSafeInteger(v)||v<0||v!==r.usage[k]) || Object.values(u).reduce((a,b)=>a+b,0)!==r.total) throw Error('Usage mismatch');
      if(u.write!==0) throw Error('Specify applicable cache-write rate');
      rows.push({round:i+1,id,arm,passed:r.grade.resolved,requests:r.calls.length,tokens:r.total,...u,cny:rateMultiplier*(u.uncached+0.02*u.read+4*u.output)/1e6});
    }
  }
  const summarize=xs=>({passed:sum(xs,r=>+r.passed),tasks:xs.length,requests:sum(xs,r=>r.requests),tokens:sum(xs,r=>r.tokens),uncached:sum(xs,r=>r.uncached),read:sum(xs,r=>r.read),output:sum(xs,r=>r.output),cny:sum(xs,r=>r.cny)});
  const jys=summarize(rows.filter(r=>r.arm==='jys')), dsh=summarize(rows.filter(r=>r.arm==='dsh'));
  return {tariff,pass:jys.passed>=dsh.passed && jys.tokens<=dsh.tokens,jys,dsh,rows};
}
if(process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href===import.meta.url){
  const runs=process.argv.slice(2).map(dir=>JSON.parse(fs.readFileSync(path.join(dir,'results.json'),'utf8')));
  const result=compare(runs, process.env.PAIRED_TARIFF);console.log(JSON.stringify(result,null,2));if(!result.pass)process.exitCode=1;
}
