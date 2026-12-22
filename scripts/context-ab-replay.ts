/** Additional deterministic boundary sweeps for saved candidates. Never sent to the model. */
import type { Case } from "./context-ab-cases.ts";

export function boundaryChecks(task: Case): Case["checks"] {
  const checks: Case["checks"] = [];
  function check(fn: string, args: unknown[], expected: unknown) {
    const expr = "m." + fn + "(" + args.map(x => JSON.stringify(x)).join(",") + ")";
    checks.push([expr, expr, expected]);
  }
  if (task.id === "shipping") {
    for (const net of [-200, 0, 1, 4999, 5000, 6799, 6800, 6801, 12000]) {
      for (const coupon of [250, 1900]) for (const member of [false,true]) for (const remote of [false,true]) {
        const base = !member && net < 6800 ? 450 : 0;
        check("shipping",[net+coupon,coupon,remote,member],base + (remote?270:0));
      }
    }
  } else if (task.id === "backoff") {
    for (const code of [408,429,500,501,502,503,504,505]) for (const attempt of [-1,0,1,2,3,4]) {
      for (const hint of [-0.5,0,0.0223,2.4101,"0.01",null]) {
        const valid = [429,502,503,504].includes(code) && attempt >= 0 && attempt < 4;
        const rate = code===429 && typeof hint==="number" && hint>=0 ? Math.min(2400,Math.ceil(1000*hint)) : 375*2**attempt;
        check("retryDelay",[code,attempt,hint],valid?rate:null);
      }
    }
  } else if (task.id === "inventory") {
    for (let k=0;k<16;k++) {
      const rows = Array.from({length:8},(_,i)=>({
        id: "w"+(8-i), onHand:(i*k+7)%15, reserved:i%3, damaged:(k+i)%4, frozen:i===k%8,
      }));
      for (const units of [1,2,4,9,15]) {
        const expected = rows.map(r=>({id:r.id,n:r.frozen?0:r.onHand-r.reserved-r.damaged}))
          .filter(r=>r.n>=units).sort((a,b)=>a.n-b.n).map(r=>r.id);
        check("allocate",[rows,units],expected);
      }
    }
  } else if (task.id === "events") {
    for (const eventId of [0,5,0.9,-1," xy "," ","00",true,{},null,Number.MAX_SAFE_INTEGER]) {
      for (const type of [" Paid ", " Purchase ", "  ", false,null]) {
        const raw = {eventId,type,id:"old",kind:"RED",payload:123};
        const id = eventId ?? raw.id;
        const value = typeof id==="string"?id.trim():typeof id==="number" && Number.isSafeInteger(id) && id>=0 ? String(id) : "";
        const word = type ?? raw.kind;
        const kind = (typeof word==="string" && word.trim().toLowerCase()) || "unknown";
        check("normalize",[raw],value ? {id:value,kind:kind==="purchase"?"order.created":kind} : null);
      }
    }
  }
  return checks;
}
