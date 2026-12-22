// Keep the structure of a result useful for diagnostics. Never retain matches
// for logging, and preserve line numbers before Read/Grep select a window.
export const REDACTED = "[REDACTED]";
const FIELD = /(?:^|[_-])(?:api[_-]?key|access[_-]?key(?:[_-]?id)?|private[_-]?key|secret(?:[_-]?key)?|password|passwd|pwd|token|authorization|credentials?|signature|auth)$/i;
const ASSIGNMENT = /(?<![\w.-])(["']?)([\w.-]{0,120}(?:key|key[_-]?id|password|passwd|pwd|token|secret|auth(?:orization)?|credentials?|signature))\1([ \t]*[:=][ \t]*)(?:"((?:\\.|[^"\\\r\n])*)"|'((?:\\.|[^'\\\r\n])*)'|(\x60[^\x60\r\n]*\x60|[^\s,;'"&}\]]+))/gi;
const PEM = /-----BEGIN ([A-Z0-9 ]{0,32}PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/g;
const mask = (value: string) => REDACTED + value.replace(/[^\r\n]/g, "");
export function sensitiveField(key: string): boolean {
  return FIELD.test(key.replace(/([a-z])([A-Z])/g, "$1_$2").replaceAll(".", "_"));
}

// Preserve common TypeScript types and references. A quoted literal with the
// same spelling is still a value, so only apply this to unquoted expressions.
function isReference(value: string): boolean {
  if (/^\x60(?:Bearer|Basic) \$\{(?:this|opts|env|process\.env)\.\w+\}\x60,?$/i.test(value)) return true;
  return /^(?:(?:process\.env|import\.meta\.env|this|opts|env|keyInfo)\.[a-z_$][\w$]*(?:\s*[,;)]|$)|(?:string|boolean|number|undefined|null)(?:[,;)]|$)|\$\{[\w.]+\}$|[A-Z_]+_PATTERN$|[a-z_$][\w$]*\.(?:split|slice|trim)\()/i.test(value);
}

export function redactSecrets(text: string): string {
  if (!text) return text;
  // A bounded process buffer can start its tail in the middle of a value.
  // Drop that partial line before looking for labels in the remaining text.
  if (text.includes("omitted")) {
    text = text.replace(/(\n\[(?:\.\.\. \d+ bytes omitted \.\.\.|earlier output omitted)\]\n)[^\r\n]+/g, "$1[REDACTED]");
  }
  if (!/key|passw|pwd|token|secret|auth|credential|signature|cookie|bearer|:\/\/|sk-|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|ASIA|eyJ/i.test(text)) return text;
  return text
    .replace(PEM, mask)
    .replace(/^([ \t]*(?:export[ \t]+)?([\w.-]{1,128})[ \t]*=[ \t]*)(["'])((?:\\.|(?!\3)[^\\])*)\3/gm,
      (whole, prefix, key, quote, value) => sensitiveField(key) && value ? prefix + quote + mask(value) + quote : whole)
    // Unquoted dotenv/YAML values may contain spaces, punctuation and "=".
    .replace(/^([ \t]*(?:export[ \t]+)?([\w.-]{1,128})[ \t]*[:=][ \t]*)([^\r\n]+)/gm,
      (whole, prefix, key, raw) => {
        const value = raw.trim();
        if (!sensitiveField(key) || !value || /^(?:["'{\[>]|Bearer |Basic )/i.test(value) || isReference(value)) return whole;
        return prefix + REDACTED;
      })
    .replace(/(\b[a-z][a-z0-9+.-]{1,24}:\/\/)[^/\s?#@]+@/gi, "$1[REDACTED]@")
    .replace(/(\b(?:Bearer|(?:proxy-)?authorization[ \t]*:[ \t]*Basic)[ \t]+)[\w.+~/=-]+/gi, "$1[REDACTED]")
    .replace(/(\b(?:set-cookie|cookie)[ \t]*:[ \t]*)[^\r\n]+/gi, "$1[REDACTED]")
    .replace(/\b(?:sk-(?:ant-|proj-)?[A-Za-z0-9_-]{16,}|gh[pousr]_[\w-]{20,}|github_pat_[\w-]{20,}|xox[baprs]-[\w-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16}|eyJ[\w-]{6,}\.[\w-]{6,}\.[\w-]{6,})\b/g, REDACTED)
    .replace(ASSIGNMENT, (whole, quote, key: string, separator: string, double, single, bare) => {
      if (!sensitiveField(key)) return whole;
      const value = double ?? single ?? bare;
      // Retain schema declarations, references and empty settings.
      if (!value || (bare && (/^(?:[=:>{\[]|(?:Bearer|Basic)$)/i.test(bare) || isReference(bare)))) return whole;
      if (quote && /^[A-Z_]+_API_KEY$/.test(value)) return whole;
      const q = double !== undefined ? '"' : single !== undefined ? "'" : "";
      return quote + key + quote + separator + q + REDACTED + q;
    });
}
