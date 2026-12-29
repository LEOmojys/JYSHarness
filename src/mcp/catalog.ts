import type { Tool } from "../tools/types.ts";
import { estimateToolTokens } from "../util/tokens.ts";

/** One catalog per query, built after role/scope filtering. No RPC or model call. */
export function mcpCatalog(tools: Tool[], window: number) {
  const external = tools.filter(t => t.name.startsWith("mcp__"));
  const limit = Math.min(6000, Math.floor(window * 0.05));
  if (!external.length || estimateToolTokens(external) <= limit) return;
  const fixed = tools.filter(t => !t.name.startsWith("mcp__") && t.name !== "ToolSearch");
  const active = new Map<string, number>();
  const servers = [...new Set(external.map(t => t.name.split("__")[1]))];
  const directory = external.map(t => t.name.slice(5)).join(", ");
  const search: Tool = {
    name: "ToolSearch", isReadOnly: true, isConcurrencySafe: () => false,
    description: "Find MCP tools by exact name or keywords and load up to 4 for the NEXT request. " +
      "Use English keywords for English tools. Older tools may be evicted. " +
      (directory.length <= 750 ? "Tools (server__name): " + directory : "Servers: " + servers.join(", ").slice(0, 600)),
    inputSchema: { type: "object", properties: {
      query: { type: "string", minLength: 1, maxLength: 256 },
      server: { type: "string" },
    }, required: ["query"], additionalProperties: false },
    async call(input) {
      const query = String(input.query).trim().toLowerCase();
      const terms = [...new Set(query.split(/[\s,]+/).filter(Boolean))].slice(0, 12);
      const matches = external.map(tool => {
        const name = tool.name.toLowerCase();
        const short = name.split("__").slice(2).join("__");
        if (input.server && name.split("__")[1] !== String(input.server).toLowerCase()) return { tool, score: 0 };
        const text = tool.description.toLowerCase();
        const score = terms.reduce((sum, term) => sum +
          ([name, name.slice(5), short].includes(term) ? 100 : short.includes(term) ? 8 : name.includes(term) ? 3 : text.includes(term) ? 1 : 0), 0);
        return { tool, score };
      }).filter(m => m.score).sort((a, b) => b.score - a.score);
      const selected: string[] = [];
      let cost = 0;
      for (const { tool } of matches) {
        const size = estimateToolTokens([tool]);
        // Allow a single larger tool, but never let one schema consume the window.
        if (size > window / 2) continue;
        if (selected.length && size + cost > limit) continue;
        active.delete(tool.name);
        active.set(tool.name, size);
        selected.push(tool.name);
        cost += size;
        if (selected.length === 4) break;
      }
      if (!selected.length) return { content: matches.length ? "Tool schema too large for this context window." :
        "No matches. Try a shorter keyword or exact tool name." };
      let total = [...active.values()].reduce((sum, n) => sum + n, 0);
      for (const [name, size] of active) {
        if (total <= limit || active.size === 1) break;
        active.delete(name);
        total -= size;
      }
      return { content: "Loaded for next request: " + selected.join(", ") };
    },
  };
  return () => [...fixed, search, ...external.filter(t => active.has(t.name))];
}
