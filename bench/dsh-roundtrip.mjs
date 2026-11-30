import { createServer } from 'node:http';
import { once } from 'node:events';
import { spawn, execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { applyPatchFile, loadDataset, scoreTests, parseTestRun } from '../src/bench/swebench.ts';
import { loadSettings } from '../src/core/config.ts';
import { resolveApiKey } from '../src/core/configStore.ts';
import { OpenAIProvider } from '../src/providers/openai.ts';
import { emptyRuleSet } from '../src/permissions/rules.ts';
import { Logger } from '../src/util/log.ts';
import { queryLoop } from '../src/core/query.ts';
import { fsTools } from '../src/tools/fsTools.ts';

const probe = process.argv.includes('--probe');
const dshRoot = process.env.PAIRED_DSH_ROOT ?? 'D:/DSH';
const artifact = path.resolve('.harness/dsh-roundtrip', `${probe?'probe':'paired'}-${Date.now()}-${process.pid}`);
mkdirSync(artifact,{recursive:true});
const {settings} = loadSettings(process.cwd());
const offline = probe || process.argv.includes('--calibrate');
const key = offline ? null : resolveApiKey('deepseek',settings.apiKeyEnv).key;
if (!offline && !key) throw Error('Missing benchmark credentials');
const model = 'deepseek-flash', effort = 'high', maxTokens = 8192, maxTurns = 32, timeout = 420000;
const logger = new Logger('error');
const instances = loadDataset('bench/datasets/swe-verified.json');
const systems = 'Act as a coding agent fixing a real open-source bug. Use the supplied file tools. Implement the patch in this workspace. The evaluator applies and runs the official tests after your turn. Read source before editing. Keep the patch focused. Finish when the requested change is ready. Batch independent Read and Grep calls in one response. Use Grep with max_results=8 to locate and inspect a small block in one call. Once context shows the exact target, edit directly. Use Read for larger ranges. Combine known same-file changes in one Edit using edits. Avoid redundant inspection of successful edits.';
const rows = [];
const hashes = Object.fromEntries(['src/core/query.ts','src/context/modelHistory.ts','src/providers/openai.ts','src/tools/fsTools.ts'].map(file=>[file,createHash('sha256').update(readFileSync(file)).digest('hex')]));
function store() { writeFileSync(path.join(artifact,'results.json'),JSON.stringify({model,effort,maxTokens,maxTurns,timeout,hashes,dshVersion:'0.2.0-rc.2',rows},null,2)+'\n'); }
function git(dir,args,options={}) {return execFileSync('git',args,{cwd:dir,windowsHide:true,maxBuffer:32*1024*1024,...options});}
function makeWorkspace(seed, dir, commit) {
  mkdirSync(path.dirname(dir),{recursive:true});
  git(path.dirname(dir),['clone','-q','--no-hardlinks','--no-checkout','-c','core.symlinks=false','-c','core.longpaths=true','-c','core.autocrlf=false',seed,dir]);
  git(dir,['checkout','-q','--detach',commit]);
  const scan = (folder) => {
    for (const entry of readdirSync(folder,{withFileTypes:true})) {
      if (entry.name === '.git') continue;
      const full = path.join(folder,entry.name);
      if (entry.isSymbolicLink()) throw Error('Snapshot contains a symlink');
      if (entry.isDirectory()) scan(full);
      else if (!entry.isFile()) throw Error('Snapshot contains a non-regular file');
    }
  };
  scan(dir);
}
const repoPolicies = new Map([
  ['pylint-dev/pylint',{source:'pylint',pythonRoot:'.'}],
  ['pytest-dev/pytest',{source:'src',pythonRoot:'src'}],
]);
const writable = (rel,source) => rel.split(path.sep)[0]===source && /\.py$/i.test(rel);
function boundedTools(workspace,source) {
  const root = realpathSync(workspace);
  const inside = (absolute) => {
    const rel = path.relative(root,absolute);
    return !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..'+path.sep) && !rel.toLowerCase().split(path.sep).includes('.git');
  };
  return fsTools.filter(tool=>['Read','Glob','Grep','Edit','Write'].includes(tool.name)).map(tool=>({ ...tool,
    toolCheck(input,context) {
      const deny = {behavior:'deny',reason:'tool_check_deny',message:'Benchmark tools are scoped to the public checkout'};
      if (tool.name === 'Glob' && (typeof input.pattern !== 'string' || /(?:^|[\\/])\.{1,2}(?:[\\/]|$)|^[\\/]|:/.test(input.pattern))) return deny;
      const raw = input.file_path ?? input.path ?? '.';
      if (typeof raw !== 'string' || path.isAbsolute(raw) || /[\u0000:]|^[\\/]/.test(raw)) return deny;
      const absolute = path.resolve(root,raw);
      if (!inside(absolute)) return deny;
      let ancestor = absolute;
      while (!lstatSync(ancestor,{throwIfNoEntry:false})) ancestor=path.dirname(ancestor);
      if (!inside(realpathSync(ancestor))) return deny;
      if (['Edit','Write'].includes(tool.name) && !writable(path.relative(root,absolute),source)) return deny;
      return tool.toolCheck?.(input,context) ?? null;
    },
  }));
}
function grade(workspace, python, inst) {
  // A detached pytest source tree lacks the module setuptools-scm generates
  // during installation. Use the dataset release line, not the seed's tagless
  // local-clone 0.1.dev version (which fails the project's minversion check).
  if(inst.repo==='pytest-dev/pytest') {
    const rel='src/_pytest/_version.py';
    if(!/^\d+(?:\.\d+)+$/.test(inst.version)) throw Error('Invalid release line');
    if(!lstatSync(path.join(workspace,rel),{throwIfNoEntry:false})) writeFileSync(path.join(workspace,rel),`version = __version__ = '${inst.version}'\nversion_tuple = __version_tuple__ = (${inst.version.split('.').join(',')})\n`,{flag:'wx'});
  }
  const patch = applyPatchFile(workspace,inst.test_patch,'official tests');
  if(!patch.ok)return {resolved:false,detail:patch.detail};
  const pyenv = {...process.env,PYTHONPATH:path.resolve(workspace,repoPolicies.get(inst.repo).pythonRoot),PYTHONDONTWRITEBYTECODE:'1'};
  // Restore truncated parametrized IDs only when collection gives one exact expansion.
  const deps=path.resolve('bench/swe-work',inst.instance_id,'grade-deps');
  if(lstatSync(deps,{throwIfNoEntry:false})) pyenv.PYTHONPATH+=path.delimiter+deps;
  const ids=[...inst.FAIL_TO_PASS,...inst.PASS_TO_PASS];
  const partial=ids.filter(id=>id.includes('[')&&!id.endsWith(']'));
  let expanded=new Map();
  if(partial.length){
    const files=[...new Set(partial.map(id=>id.split('::')[0]))];
    const collect=spawnSync(python,['-m','pytest','--collect-only','-q','--color=no',...files],{cwd:workspace,env:pyenv,encoding:'utf8',timeout:90000,windowsHide:true});
    const collected=(collect.stdout??'').split(/\r?\n/);
    for(const id of partial){
      const matches=collected.filter(node=>node.startsWith(id+' '));
      if(collect.status!==0 || matches.length!==1) throw Error(`Cannot uniquely restore ${id} (${matches.length} matches)`);
      expanded.set(id,matches[0]);
    }
    writeFileSync(path.join(path.dirname(workspace),'test-id-map.json'),JSON.stringify(Object.fromEntries(expanded),null,2));
  }
  const f2p=inst.FAIL_TO_PASS.map(id=>expanded.get(id)??id),p2p=inst.PASS_TO_PASS.map(id=>expanded.get(id)??id);
  const result = spawnSync(python,['-m','pytest','--color=no','-rA','--tb=no','-p','no:cacheprovider',...f2p,...p2p],{cwd:workspace,windowsHide:true,env:pyenv,timeout:90000,encoding:'utf8',maxBuffer:16*1024*1024});
  const raw = [result.stdout,result.stderr,result.error?.message].filter(Boolean).join('\n');
  writeFileSync(path.join(path.dirname(workspace),'pytest.log'),raw);
  return scoreTests(f2p,p2p,parseTestRun(raw,result.error?null:result.status));
}

const fileTools = new Set(['read','grep','glob','edit','write']);
const zeros = () => ({uncached:0,read:0,write:0,output:0});
function scope(dir, name, input, source) {
  if (!fileTools.has(name)) throw Error('Tool outside benchmark allowlist');
  if (name==='glob' || name==='grep') {
    const glob = name==='glob' ? input.pattern : input.include;
    if (glob!==undefined && (typeof glob!=='string' || /(?:^|[\\/])\.{1,2}(?:[\\/]|$)|^[\\/]|:/.test(glob))) throw Error('Glob outside benchmark scope');
  }
  const raw = input.file_path ?? input.path ?? '.';
  if (typeof raw!=='string' || /[\u0000-\u001f]/.test(raw)) throw Error('Invalid tool path');
  const root = realpathSync(dir);
  const target = path.resolve(root,raw);
  const check = (p) => {
    const rel = path.relative(root,p);
    if (path.isAbsolute(rel) || rel==='..' || rel.startsWith('..'+path.sep) || rel.includes(':') || rel.split(path.sep).some(part=>/^(?:\.git$|(?:con|nul|prn|aux|com[1-9]|lpt[1-9])(?:\.|$))|[ .]$/i.test(part))) throw Error('Path outside benchmark scope');
    return rel;
  };
  const rel = check(target);
  let ancestor = target;
  while (!lstatSync(ancestor,{throwIfNoEntry:false})) ancestor = path.dirname(ancestor);
  check(realpathSync(ancestor));
  if (['edit','write'].includes(name) && !writable(rel,source)) throw Error('Write outside benchmark Python source');
}
function frames(sse) {
  return sse.split(/\r?\n/).filter(line=>line.startsWith('data:')).flatMap(line=>{
    const value = line.slice(5).trim();
    return value==='[DONE]' ? [] : [JSON.parse(value)];
  });
}
function collectDshTools(events) {
  const blocks = new Map();
  for (const event of events) {
    const block = event.content_block;
    if (event.type==='content_block_start' && block?.type==='tool_use') blocks.set(event.index,{name:block.name,input:block.input,json:''});
    if (event.type==='content_block_delta' && event.delta?.type==='input_json_delta') {
      if (!blocks.has(event.index)) throw Error('Missing tool block');
      blocks.get(event.index).json += event.delta.partial_json;
    }
  }
  return [...blocks].map(([index,{name,input,json}])=>({index,name,input:json?JSON.parse(json):input}));
}
function fakeDsh(testToolScope) {
  const events = [
    {type:'message_start',message:{id:'probe',type:'message',role:'assistant',content:[],model,stop_reason:null,stop_sequence:null,usage:{input_tokens:123,output_tokens:0}}},
    {type:'content_block_start',index:0,content_block:{type:'text',text:''}},
    {type:'content_block_delta',index:0,delta:{type:'text_delta',text:'LOCAL_PROBE_OK'}},
    {type:'content_block_stop',index:0},
    {type:'message_delta',delta:{stop_reason:'end_turn',stop_sequence:null},usage:{output_tokens:5}},
    {type:'message_stop'},
  ];
  if (testToolScope) {
    const requests = [
      {name:'read',input:{file_path:'pylint/__init__.py'}},
      {name:'read',input:{file_path:'../_scope_probe_must_not_execute.txt'}},
    ];
    events.splice(1,4,...requests.flatMap(({name,input},index)=>[
      {type:'content_block_start',index,content_block:{type:'tool_use',id:`probe-tool-${index}`,name,input:{}}},
      {type:'content_block_delta',index,delta:{type:'input_json_delta',partial_json:JSON.stringify(input)}},
      {type:'content_block_stop',index},
    ]),{type:'message_delta',delta:{stop_reason:'tool_use',stop_sequence:null},usage:{output_tokens:5}});
  }
  return events.map(event=>`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}
async function relay(row, dir) {
  let priorMessages = [];
  const dsh = row.arm==='dsh';
  const server = createServer(async (req,res)=>{
    const expected = dsh ? '/messages' : '/chat/completions';
    if (req.method!=='POST' || !req.url?.endsWith(expected)) return res.writeHead(404).end();
    let call;
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks));
      if (dsh && body.tools) body.tools = body.tools.filter(tool=>!['read_image','exit_plan_mode'].includes(tool.name));
      const toolNames = body.tools?.map(tool=>tool.name ?? tool.function?.name) ?? [];
      const auxiliary = dsh && !toolNames.length && body.max_tokens<=64;
      if (row.calls.filter(item=>item.auxiliary===auxiliary).length >= (auxiliary?2:maxTurns)) {
        row.deniedRequests++;
        throw Error('Request limit reached');
      }
      call = {number:row.calls.length+1,auxiliary,requestedTokens:body.max_tokens,toolNames,usage:zeros()};
      if (!auxiliary) {
        // Measure changes in message prefixes, not tokenizer-level cache hits.
        // Keep digests only in memory; never write prompt or reasoning text.
        const next = body.messages.map(message=>createHash('sha256').update(JSON.stringify(message)).digest('hex'));
        let same = 0;
        while (same < priorMessages.length && same < next.length && priorMessages[same]===next[same]) same++;
        call.prefix = {unchangedMessages:same,previousMessages:priorMessages.length,currentMessages:next.length};
        priorMessages = next;
      }
      row.calls.push(call);
      if (toolNames.some(name=>!fileTools.has(name.toLowerCase()))) throw Error(`Unexpected advertised tools: ${toolNames.join(',')}`);
      body.model = model;
      body.max_tokens = auxiliary ? body.max_tokens : maxTokens;
      if (dsh && !auxiliary) {
        body.thinking = {type:'enabled'};
        body.output_config = {...body.output_config,effort};
      } else if (!dsh) {
        body.reasoning_effort = effort;
        body.stream_options = {...body.stream_options,include_usage:true};
      }
      const upstream = dsh ? 'https://api.deepseek.com/anthropic/v1/messages' : 'https://api.deepseek.com/v1/chat/completions';
      const headers = dsh ? {'x-api-key':key,'anthropic-version':'2023-06-01'} : {authorization:`Bearer ${key}`};
      const reply = probe ? null : await fetch(upstream,{method:'POST',headers:{...headers,'content-type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(120000)});
      let data = reply ? await reply.text() : fakeDsh(!auxiliary && row.calls.filter(item=>!item.auxiliary).length===1);
      call.status = reply?.status ?? 200;
      if (reply && !reply.ok) {
        call.error = `Upstream HTTP ${reply.status}`;
        return res.writeHead(reply.status,{'content-type':'application/json'}).end(JSON.stringify({error:{type:'invalid_request_error',message:call.error}}));
      }
      const events = frames(data);
      for (const event of events) {
        const u = event.message?.usage ?? event.usage;
        if (!u) continue;
        call.usageReported = true;
        if (dsh) {
          for (const [field,bucket] of [['input_tokens','uncached'],['cache_read_input_tokens','read'],['cache_creation_input_tokens','write'],['output_tokens','output']]) {
            if (typeof u[field]==='number') call.usage[bucket] = u[field];
          }
        } else {
          if (typeof u.completion_tokens_details?.reasoning_tokens==='number') call.reasoningTokens=u.completion_tokens_details.reasoning_tokens;
          const read = u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? 0;
          call.usage = {uncached:u.prompt_cache_miss_tokens ?? u.prompt_tokens-read,read,write:0,output:u.completion_tokens};
        }
      }
      if (dsh) {
        const calls = collectDshTools(events);
        call.proposedTools = calls.map(tool=>tool.name);
        const denied = new Set();
        for (const tool of calls) {
          try { scope(dir,tool.name,tool.input,row.source); }
          catch { denied.add(tool.index); }
        }
        if (denied.size) {
          call.scopeDenials = denied.size;
          // Preserve turn and tool IDs, but prevent DSH from executing a denied
          // call. Its native dispatcher returns a tool-not-found error to the model.
          data = events.flatMap(event=>{
            if (denied.has(event.index)) {
              if (event.type==='content_block_start') event.content_block={...event.content_block,name:'benchmark_out_of_scope',input:{}};
              if (event.type==='content_block_delta' && event.delta?.type==='input_json_delta') return [];
            }
            return [`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`];
          }).join('');
        }
      }
      res.writeHead(200,{'content-type':'text/event-stream'}).end(data);
    } catch (err) {
      const message = String(err.message ?? err).replaceAll(key ?? '[unused]','[redacted]');
      if (call) call.error = message;
      if (!res.headersSent) res.writeHead(400,{'content-type':'application/json'});
      res.end(JSON.stringify({error:{type:'invalid_request_error',message}}));
    }
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  return {base:`http://127.0.0.1:${server.address().port}`,close(){server.closeAllConnections();server.close();}};
}

const disabled = ['llm-pi-ai','llm-deepseek-account','agent-instructions','tool-bash','tool-pwsh','tool-jobs','tool-plugin-manager','tool-skill','skill-filesystem','tool-subagent','tool-subagent-fork','tool-subagent-control','tool-subagent-list-agents','tool-workflow','tool-todo','tool-goal','tool-ralph','tool-web','web-search-deepseek','web-fetch-http','mcp-resources'];
async function runDsh(row,dir,base,prompt) {
  const parent = path.dirname(dir);
  const overlay = path.join(parent,'dsh-overlay.yml');
  writeFileSync(overlay,`- id: llm-deepseek\n  config:\n    baseURL: ${base}\n    apiKeyEnv: JYS_COMPARE_RELAY_KEY\n- id: agent-default-model\n  config:\n    provider: deepseek-official\n    model: ${model}\n`+disabled.map(id=>`- id: ${id}\n  disabled: true\n`).join(''));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name])=>/^(SystemRoot|windir|Path|PATHEXT|ComSpec|SystemDrive|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE|ProgramFiles(?:\(x86\))?|ProgramData)$/i.test(name)));
  const profile = path.join(parent,'profile');
  const appData = path.join(profile,'appdata');
  const temp = path.join(profile,'temp');
  for (const folder of [appData,temp]) mkdirSync(folder,{recursive:true});
  Object.assign(env,{USERPROFILE:profile,HOME:profile,APPDATA:appData,LOCALAPPDATA:appData,TEMP:temp,TMP:temp,ELECTRON_RUN_AS_NODE:'1',JYS_COMPARE_RELAY_KEY:'compare-local-dummy-key'});
  const child = spawn(path.join(dshRoot,'DeepSeek Harness.exe'),['--expose-internals',path.join(dshRoot,'resources/app/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js'),'headless','--patch',overlay,'--json',prompt],{cwd:dir,env,windowsHide:true,stdio:['ignore','pipe','pipe']});
  let stderr='',stdout='';
  child.stderr.setEncoding('utf8').on('data',chunk=>stderr+=chunk);
  child.stdout.setEncoding('utf8').on('data',chunk=>stdout+=chunk);
  const timer = setTimeout(()=>{row.timedOut=true;child.kill();},probe?25000:timeout);
  try {
    const [code,signal] = await once(child,'close');
    row.exit = {code,signal};
    row.events = {};
    for (const line of stdout.split('\n')) {
      let data;
      try { data=JSON.parse(line); } catch { continue; }
      const kind = String(data.type ?? 'unknown');
      row.events[kind] = (row.events[kind]??0)+1;
    }
    if (probe || code!==0) writeFileSync(path.join(parent,'dsh-diagnostics.txt'),`${stderr}\n${stdout}`.replaceAll('compare-local-dummy-key','[redacted]').slice(-15000));
  } finally { clearTimeout(timer); }
}
async function runJys(row,dir,base,prompt) {
  const tools = boundedTools(dir,row.source);
  const client = new OpenAIProvider({apiKey:'local-only',baseUrl:base+'/v1',model,id:'deepseek',reasoningEffort:effort});
  const signal = AbortSignal.timeout(timeout);
  const sandbox = {mode:'workspace-write',workspaceRoot:dir};
  const events = queryLoop({provider:client,model,systemPrompt:systems,messages:[{role:'user',content:[{type:'text',text:prompt}]}],tools,preloadedToolMap:new Map(tools.map(t=>[t.name,t])),permission:{mode:'acceptEdits',rules:emptyRuleSet(),sandboxMode:'workspace-write',workspaceRoot:dir},toolContext:{workspaceRoot:dir,cwd:dir,sandbox,signal,logger,depth:0},logger,sessionId:row.id,maxTurns,maxTokens,countTokens:'off',signal,approve:async()=> 'deny'});
  let step = 0;
  for await (const event of events) {
    if (event.type==='turn_start') step++;
    if (event.type==='tool_end') row.tools.push({step,name:event.name,error:!!event.result.isError,chars:event.result.content.length});
    if (event.type==='done') {row.reason=event.reason;row.error=event.error;}
  }
}
async function run(arm,id) {
  const inst = instances.find(item=>item.instance_id===id);
  if (!inst) throw Error('Unknown case '+id);
  const seed = path.resolve('bench/swe-work',id);
  const dir = path.join(artifact,arm,id,'checkout');
  const metadata = path.join(path.dirname(dir),'git-metadata');
  const policy=repoPolicies.get(inst.repo);
  if (!policy) throw Error('No benchmark policy for '+inst.repo);
  const row = {id,arm,source:policy.source,commit:inst.base_commit,calls:[],tools:[],deniedRequests:0,startedAt:new Date().toISOString()};
  console.log('START',arm,id);
  makeWorkspace(seed,dir,inst.base_commit);
  renameSync(path.join(dir,'.git'),metadata);
  const prompt = probe ? 'Reply LOCAL_PROBE_OK.' : `Fix this issue in ${inst.repo} at ${inst.base_commit}:\n\n${inst.problem_statement.trim()}\n\nUse file tools only with paths in this public checkout. Git metadata, other folders on the machine, and shell commands are unavailable. Modify only Python source within ${policy.source}/. The independent evaluator runs the official tests after you finish.`;
  row.promptSha256 = createHash('sha256').update(prompt).digest('hex');
  const proxy = await relay(row,dir);
  const started = Date.now();
  try {
    if (arm==='dsh') await runDsh(row,dir,proxy.base,prompt);
    else await runJys(row,dir,proxy.base,prompt);
  } catch (error) { row.error=String(error).replaceAll(key??'[unused]','[redacted]'); }
  finally {
    row.ms=Date.now()-started;
    proxy.close();
    renameSync(metadata,path.join(dir,'.git'));
  }
  if (!probe) {
    git(dir,['add','--all','--',policy.source]);
    writeFileSync(path.join(path.dirname(dir),'model.patch'),git(dir,['diff','--cached','--binary'],{encoding:'utf8'}));
    row.grade=grade(dir,path.join(seed,'.venv','Scripts','python.exe'),inst);
  }
  row.usage=zeros();
  for (const call of row.calls) for (const bucket of Object.keys(row.usage)) row.usage[bucket]+=call.usage[bucket];
  row.total=Object.values(row.usage).reduce((sum,value)=>sum+value,0);
  rows.push(row);store();
  console.log(JSON.stringify({arm,id,grade:row.grade,exit:row.exit,reason:row.reason,error:row.error,ms:row.ms,requests:row.calls.length,usage:row.usage,total:row.total,issues:row.calls.filter(call=>call.error).map(call=>call.error),tools:probe?row.calls.map(call=>call.toolNames):undefined}));
}
console.log('ARTIFACT',artifact);
const cases = (process.env.PAIRED_CASES??'4661,6386,6903').split(',').map(id=>/^\d+$/.test(id)?`pylint-dev__pylint-${id}`:id);
if (process.argv.includes('--calibrate')) {
  const raw = JSON.parse(readFileSync('bench/datasets/swe-verified.json','utf8'));
  for(const id of cases){
    const inst=instances.find(i=>i.instance_id===id);
    const seed=path.resolve('bench/swe-work',id);
    const gold=raw.find(i=>i.instance_id===id)?.patch;
    if(!gold || !repoPolicies.has(inst.repo)) throw Error('Missing calibration inputs');
    for(const patched of [false,true]) {
      const dir=path.join(artifact,patched?'gold':'base',id,'checkout');
      makeWorkspace(seed,dir,inst.base_commit);
      if(patched && !applyPatchFile(dir,gold,'reference patch').ok) throw Error('Cannot apply gold patch');
      const result=grade(dir,path.join(seed,'.venv','Scripts','python.exe'),inst);
      console.log(id,patched?'gold':'base',result.detail);
      if(result.resolved!==patched || result.p2pFailed!==0 || (!patched && result.f2pPassed!==0)) throw Error('Invalid calibration');
    }
  }
} else if (probe) {
  await run('dsh',cases[0]);
  const row = rows[0];
  if (row.exit?.code!==0 || row.calls.filter(call=>!call.auxiliary).length!==2 || row.calls.reduce((n,call)=>n+(call.scopeDenials??0),0)!==1) throw Error('DSH probe did not recover from a denied tool call');
}
else {
  const arms = process.env.PAIRED_ARMS?.split(',');
  await Promise.all(cases.map(async (id,index)=>{
    const order = arms ?? (index%2===0?['jys','dsh']:['dsh','jys']);
    for (const arm of order) await run(arm,id);
  }));
}
