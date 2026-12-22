/** Replay measured usage by default. --live sends only generated fixtures. */
import { strict as assert } from "node:assert";
import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createProvider } from "../src/providers/index.ts";
import { userMessage, type Message } from "../src/core/types.ts";
import { estimateTokens, estimateMessagesTokens, estimatorFor, extendedBudget, TokenCalibrator, type MeasuredPrefix } from "../src/util/tokens.ts";

const model = "deepseek-flash";
const file = "docs/context-budget-results.json";
const system = "Synthetic text measurement. Respond with just OK. Do not call tools.";
const live = process.argv.includes("--live");
const provider = live ? createProvider({ providerName:"deepseek", model, settings:{baseUrl:"https://api.deepseek.com/v1"} }).provider : undefined;
type Sample = { digest: string; input: number; cached: number; output: number };
const results: Sample[] = live ? [] : JSON.parse(readFileSync(file,"utf8")).results;
const formatters: ((i: number) => string)[] = [
  i => "校验第" + i + "笔退款记录，金额超过原订单实付金额时应拒绝本次操作。已完成的退款不可再次提交。检查操作日志并记录失败原因。",
  i => "Case " + i + ": verify removal of expiring entries after the worker has stopped. Verify the next refresh keeps active products available.",
  i => "SELECT sku, SUM(amount) FROM returns WHERE shop_id = " + (800+i) + " AND state != 'cancelled' GROUP BY sku;",
  i => JSON.stringify({id:i, cents:309*i, tags:["refund","partial"], at:"2026-03-18T15:36:21Z", note:"复核通过"}),
  i => createHash("sha384").update("archive-part-"+i).digest("base64"),
  i => "Error: timeout after 1500ms\n    at fetchCart (cart.ts:" + (i+4) + ":16)\n    at async sync (worker.ts:16:3)",
  i => [i, i*331.7, i+7801, -(i+45), String(i*171).padStart(7,"0")].join(","),
  i => "async function save" + i + "(row: Order) {\n  if (!row.valid) throw new Error('invalid order');\n  await db.save(row);\n}",
];
const estimate = estimatorFor("deepseek",model);
const oldCal = new TokenCalibrator(), newCal = new TokenCalibrator();
let previous: MeasuredPrefix | undefined;
let messages: Message[] = [];
let reused = 0;
const errors = [0,0,0];
for (const [index,format] of formatters.entries()) {
  const text = Array.from({length:index === 0 ? 120 : 45}, (_,i) => format(i+1)).join("\n");
  if (index) messages = [...messages, {role:"assistant",content:[{type:"text",text:"OK"}]}];
  messages = [...messages,userMessage(text)];
  const digest = createHash("sha256").update(JSON.stringify({model,system,messages})).digest("hex");
  if (provider) {
    for await (const ev of provider.stream({model,system,messages,tools:[],maxTokens:8,temperature:0,
        disableThinking:true,signal:AbortSignal.timeout(45000)})) {
      if (ev.type !== "done") continue;
      const u = ev.message.usage!;
      const cached = u.cacheReadTokens ?? 0;
      results.push({digest, input:u.inputTokens+cached+(u.cacheCreationTokens??0),cached,output:u.outputTokens});
    }
  }
  const {digest: expected,input,cached} = results[index];
  assert.equal(digest,expected);
  assert(input>0 && cached<=input);
  const old = estimateTokens(system)+estimateMessagesTokens(messages);
  const raw = estimate(system)+estimateMessagesTokens(messages,estimate);
  const extended = extendedBudget(previous,messages,raw,newCal.factor());
  if (extended !== undefined) reused++;
  const baseline = Math.round(old*oldCal.factor()), calibrated = Math.round(raw*newCal.factor());
  const predictions = [baseline,calibrated,extended??calibrated];
  console.log(index+1, {input,cached,baseline,calibrated,extended});
  predictions.forEach((value,j)=>errors[j]+=Math.abs(value/input-1));
  oldCal.record(old,input);
  newCal.record(raw,input);
  previous = cached >= input/2 ? {view:messages,input,raw} : undefined;
}
assert.equal(results.length,formatters.length);
if (provider) writeFileSync(file,JSON.stringify({model,results},null,2)+"\n");
console.log("prefix reuse",reused,"MAPE (%)",errors.map(e=>(100*e/results.length).toFixed(2)));
