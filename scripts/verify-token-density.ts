/** Measure only generated fixtures. No workspace files, tools or user prompts sent. */
import { createProvider } from "../src/providers/index.ts";
import { userMessage } from "../src/core/types.ts";
import { estimateFlashTokens, estimateTokens } from "../src/util/tokens.ts";
import { readFileSync, writeFileSync } from "node:fs";
import { strict as assert } from "node:assert";
import { createHash } from "node:crypto";

const file = "docs/context-density.json";
const model = "deepseek-flash";
const fixtures = [
  ["zh", "新订单创建后，我们先核对商品库存和收件地址。如果购买数量超过当前库存，需要给用户提示并保留购物车。", "请逐条检查缓存配置是否有效，重点记录失效时间、服务重启时的加载顺序以及并行任务之间的相互影响。"],
  ["en", "The scheduler keeps requests in arrival order. Once a worker is ready it obtains the next task and processes pending entries.", "Customers can return unopened packages within thirty days of delivery. Managers approve refunds only after the parcel arrives."],
  ["ts", "export function balanceN(n: number, tax = 0) { return Math.max(0, n - tax) + N; }", "const readN = (list: Item[]) => list.filter(x => x.enabled && x.count >= N).map(x => x.name);"],
  ["py", "def total_N(rows):\n    return sum(x.get('amount', 0) for x in rows if x['id'] > N)", "for key_N, value in source.items():\n    if value is not None:\n        target[key_N] = value + N"],
  ["json",'{"shard":N,"active":true,"items":[2,4,8],"metadata":{"role":"user","region":"us-east"}}','{"type":"shipment","number":N,"price":193.55,"sku":"PK-201","status":"completed","tags":[]}'],
  ["logs","2026-06-12 09:27:18 [INFO] job N queue=32 duration=312ms worker=8","[2026-01-01T03:30:58Z] batch N result=finished retries=0 rows=3834"],
  ["numbers","N 3921045.42423 000012324 212.3 10293845 576423-38462-112233","N,04673484,934852.2,-928.9897,388889,19929,0109943481"],
  ["base64","",""],
];
function sample(i:number,j:number) {
  return Array.from({length:65},(_,k)=>i===7 ? createHash("sha512").update(j+"/"+k).digest("base64") :
    fixtures[i][j+1].replace(/\bN\b|N(?=\()/g,String(13000+k))).join("\n");
}
const key = (i:number,j:number) => fixtures[i][0] + "-" + (j?"holdout":"train");
const measures:Record<string,number> = {};
if (process.argv.includes("--live")) {
  const {provider}=createProvider({providerName:"deepseek",model,settings:{baseUrl:"https://api.deepseek.com/v1"}});
  for(const j of [0,1]) for(let i=0;i<fixtures.length;i++) {
    for await(const ev of provider.stream({model,system:"Reply OK only.",messages:[userMessage(sample(i,j))],
      tools:[],maxTokens:8,disableThinking:true,temperature:0,signal:AbortSignal.timeout(30000)})) {
      if(ev.type!=="done")continue;
      const u=ev.message.usage!;
      measures[key(i,j)] = u.inputTokens+(u.cacheReadTokens??0);
      console.log(key(i,j),measures[key(i,j)]);
    }
    assert(measures[key(i,j)]>0);
  }
  writeFileSync(file, JSON.stringify({model,measures}, null, 2)+"\n");
} else Object.assign(measures, JSON.parse(readFileSync(file,"utf8")).measures);
for (const j of [0,1]) {
  let old=0,updated=0;
  for(let i=0;i<fixtures.length;i++) {
    const s=sample(i,j);
    const cjk = s.match(/[\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/g)?.length??0;
    const before=Math.ceil(cjk+(s.length-cjk)/3.6)+8+estimateTokens("Reply OK only.");
    const after=estimateFlashTokens(s)+4+estimateTokens("Reply OK only.");
    const actual=measures[key(i,j)];
    console.log(key(i,j),s.length,before,after,actual,(s.length/actual).toFixed(2));
    old+=Math.abs(before/actual-1);updated+=Math.abs(after/actual-1);
  }
  console.log("mean absolute percentage error",100*old/fixtures.length,100*updated/fixtures.length);
}
