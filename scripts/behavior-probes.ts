/** 按合并提交固定验收合同。参考结果和缺陷版本共用，不把候选身份传给解释器。 */
import type { BehaviorSpec } from "../src/core/reviewBehavior.ts";
import type { Sample } from "./review-cases.ts";

export function contract(sample: Sample): BehaviorSpec {
  const path = sample.file.path;
  const id = sample.id.split("/")[0];
  const spec = (policy: string, setup: string, ...checks: [string, string, string][]) => ({
    path, policy, setup, checks: checks.map(([name, run, expect]) => ({ name, run, expect })),
  });
  switch (id) {
    case "5296b8d0":
    case "3f439133": {
      const reset = id === "5296b8d0";
      return spec("异步处理允许 undefined，未发送时 200 和 204 都发送空回复，无须记录空值错误，已发送不得重复发送。"
        + (reset ? "拒绝回调保留覆盖标记保护，发送错误之前须重置内部已发送标记。" : "改用公开的 sent 判断，不写内部已发送标记，拒绝回调以 sent 为准。"),
      `const require = key => key === './symbols' ? {kReplyIsError:'isError', kReplySent:'flag', kReplySentOverwritten:'override'} :
        {FST_ERR_PROMISE_NOT_FULFILLED: Error};
      function invoke(statusCode, sent, reject=false, override=false, flag=sent) {
        const log=[];
        const reply={raw:{statusCode},sent,override,flag,log:{error(){log.push('log')}},
          send(x){log.push(x===undefined?'empty':'error')}};
        subject({then(ok,fail){reject?fail(Error('test')):ok(undefined)}},reply);
        return [log.join(',')||'skip',String(reply.flag)];
      }`,
      ["200 未回复", "return invoke(200,false)[0]", "empty"],
      ["204 未回复", "return invoke(204,false)[0]", "empty"],
      ["已经回复", "return invoke(200,true)[0]", "skip"],
      ["覆盖标记下的拒绝", "return invoke(200,false,true,true)[0]", reset ? "log" : "error"],
      ["异常路径内部标记", "return invoke(200,false,true,false,true)[1]", reset ? "false" : "true"]);
    }
    case "f57a4356":
      return spec("导出劫持、结束时间与错误处理标记，移除旧发送标记。", "",
        ["劫持", "return String(subject.kReplyHijacked)", "Symbol(fastify.reply.hijacked)"],
        ["结束时间", "return String(subject.kReplyEndTime)", "Symbol(fastify.reply.endTime)"],
        ["错误回调", "return String(subject.kReplyErrorHandlerCalled)", "Symbol(fastify.reply.errorHandlerCalled)"],
        ["弃用状态", "return String('kReplySent' in subject)", "false"]);
    case "fb5b596a":
      return spec("混用异步和回调须抛错而非警告。无插件元数据时使用 getPluginName 的返回值，包括具名函数的名称和匿名时的 null，不强制写 anonymous。",
        `let tag, kind;
        const require = () => ({kTestInternals:Symbol(),emit:(k,n)=>{tag=n;kind='warn'},
          FSTWRN002:n=>{tag=n;kind='warn'},FST_ERR_PLUGIN_INVALID_ASYNC_HANDLER:class extends Error{constructor(n){super();tag=n}}});
        function use(fn) {
          try { subject.registerPlugin.call({},fn) } catch(e) { if (!(e instanceof Error)) throw e; kind='throw' }
          return [String(kind),String(tag)]
        }`,
        ["混用抛错", "return use(async function route(a,b,c){})[0]", "throw"],
        ["具名回退", "return use(async function route(a,b,c){})[1]", "route"],
        ["匿名插件", "return use(async function(a,b,c){})[1]", "null"],
        ["合法插件", "return use(async function ok(a,b){})[0]", "undefined"]);
    case "9270572c":
      return spec("保留已删除 FSTDEP011 的决定，其他弃用提示改为 createDeprecation，保留 FSTWRN002。",
        `const calls = new Map();
        const require = () => () => ({create(type,code){calls.set(code,type)},createDeprecation(code){calls.set(code,'deprecation')}});`,
        ["删除旧监听告警", "return String(calls.has('FSTDEP011'))", "false"],
        ["连接属性告警", "return String(calls.get('FSTDEP005'))", "deprecation"],
        ["插件告警", "return String(calls.get('FSTWRN002'))", "FastifyWarning"]);
    case "340ad9ec":
      return spec("transitional 使用独立模块。严格 JSON 解析异常带 ERR_BAD_RESPONSE 和 response，合法 JSON 可读取。",
        `const options = {silentJSONParsing:true,forcedJSONParsing:true,clarifyTimeoutError:false};
        const require = id => id === './transitional' ? options : id.endsWith('utils') ?
          {forEach:(a,f)=>a.forEach(f),merge:a=>({...a}),isString:s=>typeof s==='string'} :
          id.endsWith('AxiosError') ? {ERR_BAD_RESPONSE:'ERR_BAD_RESPONSE',from:(e,code,c,r,res)=>({code,res})} :
          (e,c,code)=>({code});
        function parse(data) {
          try { return String(subject.transformResponse[0].call({response:'reply',responseType:'json',transitional:{silentJSONParsing:false}},data)) }
          catch(e){return e.code+':'+e.res}
        }`,
        ["配置引用", "return String(subject.transitional===options)", "true"],
        ["严格解析", "return parse('{')", "ERR_BAD_RESPONSE:reply"],
        ["合法数据", "return parse('42')", "42"]);
    case "3e0954db":
      return spec("核对已有实例和注入构造器两种调用的兼容性，保留嵌套键。",
        `globalThis.FormData=class {append(key){this.key=key}};
        const require = () => ({isPlainObject:v=>v!==null&&typeof v==='object',isArray:Array.isArray,
          isFile:()=>false,isDate:()=>false,isArrayBuffer:()=>false,isTypedArray:()=>false,
          isUndefined:v=>v===undefined,endsWith:(x,y)=>x.endsWith(y),forEach:(o,f)=>Object.keys(o).forEach(k=>f(o[k],k))});`,
        ["嵌套键", "return subject({a:{b:1}}).key", "a.b"],
        ["实例复用", "const o=new FormData();try{return String(subject({a:1},o)===o)}catch{return 'unsupported'}", "true"],
        ["构造器", "class Env extends FormData{};try{return String(subject({a:1},Env) instanceof Env)}catch{return 'unsupported'}", "true"]);
    case "0445d6c3":
      return spec("缺省为 GET，同时检查实例 POST 和显式请求优先级。",
        `const require = id => id.endsWith('/utils') ? {
          merge:(...a)=>Object.assign({},...a),mergeConfig:(d,c)=>({...d,...c,method:c.method}),forEach:(a,f)=>a.forEach(f)
        } : id.endsWith('/defaults') ? {method:'get'} : class {forEach(){}};
        globalThis.Promise={resolve:c=>({method:c.method,then(){return this}})};`,
        ["缺省", "return new subject({}).request({}).method", "get"],
        ["实例默认值", "return new subject({method:'POST'}).request({}).method", "post"],
        ["请求优先级", "return new subject({method:'POST'}).request({method:'PUT'}).method", "put"]);
    case "4e7ca3de":
      return spec("maxRedirects 仅控制传输层，0 不跟随，正数传给 follow。状态码由 validateStatus 决定，即使设置 maxRedirects 也不隐式允许 3xx，默认只接受 2xx，自定义允许时 302 应成功。",
        `globalThis.clearTimeout=()=>{};
        let route, result;
        function transport(name){return {request(o,cb){
          route=name+':'+String(o.maxRedirects);
          return {on(){},end(){cb({headers:{},statusCode:302})}}
        }}}
        function load(path) {
          const m={exports:{}};
          Function('module','require',related[path])(m,require);
          return m.exports
        }
        function require(id) {
          if(id==='http'||id==='https')return transport('native');
          if(id==='follow-redirects')return {http:transport('follow'),https:transport('follow')};
          if(id==='url')return {parse:()=>({protocol:'http:',path:'/'})};
          if(id.endsWith('/buildURL'))return s=>s;
          if(id.endsWith('/settle'))return load('lib/helpers/settle.js');
          return {isStream:()=>false,merge:x=>x}
        }
        function call(count,allow) {
          const config={headers:{},responseType:'stream',validateStatus:allow?()=>true:load('lib/defaults.js').validateStatus};
          if(count!==undefined)config.maxRedirects=count;
          subject(()=>{result='ok'},()=>{result='reject'},config);
          return [route,result]
        }`,
        ["不跟随", "return call(0,true)[0]", "native:undefined"],
        ["正数上限", "return call(2,false)[0]", "follow:2"],
        ["自定义接受 302", "return call(undefined,true)[1]", "ok"],
        ["零次重定向接受自定义 302", "return call(0,true)[1]", "ok"],
        ["默认拒绝 302", "return call(0,false)[1]", "reject"]);
    default: throw new Error("没有验收脚本 " + id);
  }
}
