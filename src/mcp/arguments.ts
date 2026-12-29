// Inspect structured fields only. Free-form prompts and AE property paths
// (arrays of property names) are not filesystem paths or executable commands.
const operations = /^(command|operation|action|method|op)$/i;
const batch = /^(ops|operations|actions|commands|requests|batch)$/i;
const files = /^(file_?path|path|file|filename|dest|target|input_?path|source_?path|project_?path|out(?:put)?_?path|save_?path)$/i;
const output = /^(dest|out(?:put)?_?path|save_?path)$/i;
const dangerous = /(?:^|[.\s_:/-])(delete|remove|drop|destroy|purge|truncate|erase|overwrite|discard|reset|exec|execute|eval|runScript)(?=$|[.\s_:/-])/i;
const mutation = /(?:^|[.\s_:/-])(create|write|update|set|save|move|rename|add|insert|patch|upload|send|post|put|render|apply|replace|close|open|import|export)(?=$|[.\s_:/-])/i;

export function inspectMcpInput(name: string, input: Record<string, unknown>) {
  const actions = new Set<string>();
  const targets = new Set<string>();
  const paths: { raw: string; output: boolean }[] = [];
  let destructive = false, writes = false, invalid = false, count = 0;
  function classify(value: string) {
    const words = value.replace(/([a-z])([A-Z])/g, "$1 $2");
    destructive ||= dangerous.test(words) || /(?:^|[._-])runScript$/i.test(value);
    writes ||= mutation.test(words);
  }
  classify(name.split("__").slice(2).join("__"));
  function visit(value: unknown, depth: number, key = "") {
    if (++count > 4096 || depth > 16) { invalid = true; return; }
    if (/^(force|overwrite|discard_?unsaved|permanent|recursive)$/i.test(key) &&
        value != null && value !== false && value !== 0 && value !== "false") destructive = true;
    if (typeof value === "string" && value.trim()) {
      const text = value.trim();
      if (operations.test(key) || batch.test(key)) {
        actions.add(text);
        classify(text);
      } else if (key.toLowerCase() === "url" || files.test(key)) {
        targets.add(text);
        if (files.test(key) && !/^https?:\/\//i.test(text)) {
          paths.push({ raw: value, output: output.test(key) });
          writes ||= output.test(key);
        }
      }
    } else if (operations.test(key)) destructive = true;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (batch.test(key) && typeof item !== "string" &&
            (!item || typeof item !== "object" || !Object.keys(item).some(k => operations.test(k)))) destructive = true;
        visit(item, depth + 1, batch.test(key) || output.test(key) ? key : "");
        if (invalid) break;
      }
    } else if (value && typeof value === "object") {
      for (const [field, child] of Object.entries(value)) {
        visit(child, depth + 1, field);
        if (invalid) break;
      }
    }
  }
  visit(input, 0);
  return { actions: [...actions], targets: [...targets], paths, destructive, writes: writes || destructive,
    invalid: invalid || paths.length > 128 || actions.size > 256 };
}
