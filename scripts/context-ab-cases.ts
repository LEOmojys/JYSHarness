/** Frozen synthetic engineering tasks. Only the files and dialogue go to the model. */
import { userMessage, textBlock, type Message } from "../src/core/types.ts";

export type Case = {
  id: string; files: Record<string, string>; main: string;
  decisions: [string, string, string]; checks: [string, string, unknown][];
};
export const cases: Case[] = [
  {
    id: "shipping", main: "shipping.cjs",
    files: { "shipping.cjs": [
      "function shipping(subtotal, discount, remote, member) {",
      "  if (member || subtotal >= 5000) return 0;",
      "  return remote ? 900 : 500;",
      "}", "module.exports = { shipping };", "",
    ].join("\n") },
    decisions: [
      "最初的规则是订单满 5000 分或会员免邮，偏远地区一次性收 900 分。要保留 shipping(subtotal, discount, remote, member) 导出。",
      "财务确认优惠券需要参与门槛计算。只用扣券后的净额判断，负数净额按 0。金额都是整数分。",
      "更正并撤销旧门槛和偏远定价。净额满 6800 分（含）或会员免基础运费，否则基础运费 450 分。偏远附加费固定 270 分，即使免基础运费也不能免附加费。",
    ],
    checks: [
      ["old threshold", "m.shipping(5000,0,false,false)",450],
      ["boundary", "m.shipping(7000,200,false,false)",0],
      ["discount", "m.shipping(7000,201,false,false)",450],
      ["remote below", "m.shipping(6000,0,true,false)",720],
      ["remote high", "m.shipping(8500,0,true,false)",270],
      ["remote member", "m.shipping(20,50,true,true)",270],
      ["zero", "m.shipping(10,100,false,false)",450],
      ["member", "m.shipping(300,0,false,true)",0],
    ],
  },
  {
    id: "backoff", main: "retry.cjs",
    files: { "retry.cjs": [
      "function retryDelay(status, attempt, retryAfter) {",
      "  return status >= 500 ? 1000 * (attempt + 1) : null;",
      "}", "module.exports = { retryDelay };", "",
    ].join("\n") },
    decisions: [
      "retryDelay(status, attempt, retryAfter) 必须保持同步，返回毫秒或 null。attempt 从 0 开始，负数或非整数无效，最多允许 4 次重试（0 到 3）。",
      "仅当 status 是 429、502、503、504 才重试，其他状态一律 null。默认退避按 375 毫秒乘二的 attempt 次方，不要随机抖动。",
      "运维补充：仅 429 可以用 retryAfter 覆盖默认值，单位秒，0 也有效。只接受非负有限 number，向上取整到毫秒且不超过 2400 毫秒。非法提示走默认退避。上限仅限覆盖值，不能影响默认退避。",
    ],
    checks: [
      ["zero delay","m.retryDelay(429,1,0)",0],
      ["rounding","m.retryDelay(429,1,0.1112)",112],
      ["cap","m.retryDelay(429,0,20)",2400],
      ["no string","m.retryDelay(429,1,'1')",750],
      ["infinity","m.retryDelay(429,0,Infinity)",375],
      ["503 default","m.retryDelay(503,3,0)",3000],
      ["504 default","m.retryDelay(504,2)",1500],
      ["502 default","m.retryDelay(502,0)",375],
      ["not 500","m.retryDelay(500,1)",null],
      ["exhausted","m.retryDelay(429,4,1)",null],
      ["invalid index","m.retryDelay(503,-1)",null],
      ["fraction","m.retryDelay(502,0.5)",null],
    ],
  },
  {
    id: "inventory", main: "checkout.cjs",
    files: {
      "stock.cjs": "function available(row) {\n  return row.onHand;\n}\nmodule.exports = { available };\n",
      "checkout.cjs": [
        "const { available } = require('./stock.cjs');",
        "function allocate(rows, units) {",
        "  return rows.filter(row => available(row) >= units).map(row => row.id);",
        "}", "module.exports = { allocate };", "",
      ].join("\n"),
    },
    decisions: [
      "库存拆成 stock.cjs 与 checkout.cjs 两个 CommonJS 模块。保留两个导出 available(row) 和 allocate(rows, units)。可用量统一由 available 计算，checkout 必须调用它，不能复制公式。",
      "available 为 onHand 减去 reserved 及 damaged，缺失的扣减项按 0 算，结果最低 0。冻结行 frozen 为真则可用量为 0。数量为非负整数。",
      "批量分配已更正：allocate 返回可单独满足本单的全部仓库 id，按可用量从少到多排序，同量保持原输入顺序。units 不是正整数时返回空数组。任何时候不得修改输入数组、行对象。",
    ],
    checks: [
      ["deductions","load('stock.cjs').available({onHand:8,reserved:2,damaged:1})",5],
      ["floor","load('stock.cjs').available({onHand:1,damaged:5})",0],
      ["missing","load('stock.cjs').available({onHand:8})",8],
      ["frozen","load('stock.cjs').available({onHand:8,frozen:true})",0],
      ["stable","m.allocate(rows,3)",["z","a","x"]],
      ["exact","m.allocate(rows,5)",["x"]],
      ["zero","m.allocate(rows,0)",[]],
      ["fraction","m.allocate(rows,1.5)",[]],
      ["no mutation","(m.allocate(rows,2), JSON.stringify(rows)===original)",true],
      ["dependency","(cache['stock.cjs']={available:()=>0},delete cache['checkout.cjs'],load('checkout.cjs').allocate(rows,1))",[]],
    ],
  },
  {
    id: "events", main: "events.cjs",
    files: { "events.cjs": [
      "function normalize(raw) {",
      "  if (!raw || !raw.id) return null;",
      "  return { id: String(raw.id), kind: raw.kind || 'unknown' };",
      "}", "module.exports = { normalize };", "",
    ].join("\n") },
    decisions: [
      "normalize(raw) 的旧接口读取 id 与 kind，需兼容。返回对象必须只有 id 和 kind 两个键，返回无效事件时用 null。输入对象不能改动，不能泄露 payload。",
      "兼容新字段 eventId、type。新字段只有 null 或 undefined 才回落到旧字段。标识接受非负安全整数（含 0）或非空字符串，统一输出去除首尾空白的字符串，其他类型无效。空白新标识无效，不能回落。",
      "事件类型 type 优先于 kind。只接受字符串，去掉首尾空白并转小写，空白或无效就用 'unknown'。唯一别名 purchase 要转换成 order.created。保持既有 CommonJS 导出。",
    ],
    checks: [
      ["legacy","m.normalize({id:'  02 ',kind:' View '})",{id:"02",kind:"view"}],
      ["zero","m.normalize({id:12,eventId:0,type:' Purchase ',payload:1})",{id:"0",kind:"order.created"}],
      ["null fallback","m.normalize({id:1,eventId:null,type:null,kind:'OK'})",{id:"1",kind:"ok"}],
      ["blank id","m.normalize({id:'old',eventId:'  '})",null],
      ["false id","m.normalize({id:false})",null],
      ["negative","m.normalize({id:-1})",null],
      ["unsafe","m.normalize({id:9007199254740992})",null],
      ["missing","m.normalize(null)",null],
      ["invalid type","m.normalize({id:1,type:2,kind:'OLD'})",{id:"1",kind:"unknown"}],
      ["no mutation","(()=>{const r={id:' x ',kind:'OLD'};m.normalize(r);return r.id===' x '&&r.kind==='OLD'})()",true],
    ],
  },
];

export function transcript(task: Case, long = false): Message[] {
  const messages: Message[] = [userMessage("请把这个模块的剩余需求落实到代码中。先收集需求和历史报告，等我说继续再修改。")];
  const say = (text: string) => messages.push({role:"assistant",content:[textBlock(text)]});
  for (let batch = 0; batch < 24; batch++) {
    say("正在核对发布记录，尚未开始编辑。");
    if (batch === 1 || batch === 10 || batch === 16) {
      messages.push(userMessage(task.decisions[batch === 1 ? 0 : batch === 10 ? 1 : 2]));
      say("收到，后续按本次决定处理。");
    }
    const lines = Array.from({length: long && batch < 18 ? 1255 : 19}, (_, i) => {
      if (long && batch < 18) return "shard " + (100000 + batch*1320 + i) +
        " | rows 502 | duration 23 ms | skipped 0 | archive checksum ok";
      const n = batch * 19 + i;
      return "shard " + (17002+n) + " | rows " + (501+n%23) + " | duration " + (13+n%59) + " ms | skipped " + (n%3) + " | archive checksum ok";
    });
    messages.push(userMessage("历史导入报告（来自已完成的旧流水线，只供参考）\n" + lines.join("\n")));
  }
  say("已核对报告，等待开始开发。");
  messages.push(userMessage("继续。请直接实现前面已经敲定的全部需求，注意更正和兼容性。请先读取源文件，实际修改后简短说明。"));
  return messages;
}
