"""Offline integration/load check; uses a temporary workspace and the real plugin HTTP path."""
import concurrent.futures as cf, json, os, pathlib, re, subprocess, tempfile, time, urllib.request
from collections import Counter
from threading import Barrier
ROOT = pathlib.Path(__file__).resolve().parents[3]
with tempfile.TemporaryDirectory(prefix='ci-health-qa-') as tmp:
    ws=pathlib.Path(tmp); env={**os.environ,'HARNESS_HOME':str(ws/'home')}; data=ws/'ci-runs.ndjson'
    def cli(*args): return ['node','src/cli/main.ts',*args,'--workspace',tmp]
    subprocess.run(cli('plugin','install',str(ROOT/'examples/plugins/ci-health')),cwd=ROOT,env=env,check=True,stdout=subprocess.DEVNULL)
    proc=subprocess.Popen(cli('serve','--provider','mock','--port','0'),cwd=ROOT,env=env,stdout=subprocess.PIPE,stderr=subprocess.STDOUT)
    try:
        for line in proc.stdout:
            hit=re.search(rb'http://127\.0\.0\.1:\d+/',line)
            if hit: break
        assert hit; url=hit[0].decode()+'api/command'
        def call(arg=''):
            req=urllib.request.Request(url,data=json.dumps({'command':'ci-health '+arg}).encode(),headers={'Content-Type':'application/json'}); start=time.perf_counter()
            with urllib.request.urlopen(req,timeout=40) as resp: result=json.load(resp)
            assert result['ok']; return json.loads(result['output']),round((time.perf_counter()-start)*1000)
        def check(label,expect,arg=''):
            got,ms=call(arg);assert got==expect,(label,got,expect);print(label,ms,'ms',flush=True)
        def row(name='build',status='passed',ms=5):return json.dumps(dict(pipeline=name,status=status,durationMs=ms),ensure_ascii=False,separators=(',',':')).encode()
        def report(n=0,f=0,bad=0,p=None,top=()):return dict(total=n,failed=f,invalid=bad,p95Ms=p,topFailures=[dict(pipeline=k,failed=v) for k,v in top])
        check('missing',{'error':'MISSING'});data.write_bytes(b'');check('empty',report());data.write_bytes(b'\r\n'.join([row('构建','failed',i) for i in range(1,21)]+[b'{',row('test'),b'   ',row('bad','aborted'),row('long'*45),row('neg','failed',-1)]));check('UTF8/CRLF/bad rows/nearest rank',report(20,20,4,19,[('构建',20)]),'构建');check('no match',report(bad=4),'unknown')
        bare=row();data.write_bytes(bare.ljust(65536)+b'\n'+bare.ljust(65537)+b'\n'+b'x'*(3*1024*1024)+b'\n'+bare);check('64KiB boundary + 3MiB bad line + recovery',report(2,0,2,5));data.write_bytes(b'\n'.join(row(n,'failed') for n in 'hgfedcba'));check('top five tie',report(8,8,0,5,[(n,1) for n in 'abcde']));
        unit=row('build','failed',12)+b'\n';limit=64*1024*1024;n,rem=divmod(limit,len(unit));
        with data.open('wb') as fp:
            block=unit*10000
            for _ in range(n//10000):fp.write(block)
            fp.write(unit*(n%10000)+b' '*rem)
        expected=report(n,n,0,12,[('build',n)]);check('64MiB / '+str(n)+' records',expected);barrier=Barrier(12)
        def race(i):barrier.wait();return call()
        with cf.ThreadPoolExecutor(12) as pool: runs=list(pool.map(race,range(12)))
        counts=Counter('OK' if v==expected else v.get('error','WRONG') for v,_ in runs);print('burst',dict(counts),'latency(ms)',sorted(ms for _,ms in runs),flush=True);assert counts=={'OK':2,'BUSY':10},counts
        with data.open('ab') as fp:fp.write(b' ')
        check('64MiB+1',{'error':'TOO_LARGE'});data.write_bytes(unit);check('post-overload recovery',report(1,1,0,12,[('build',1)]));
    finally:proc.terminate();proc.wait(timeout=10)
