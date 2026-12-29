/** Connect every configured MCP server; failures degrade instead of crashing. */
import type { HarnessSettings } from "../core/config.ts";
import type { Tool } from "../tools/types.ts";
import type { Logger } from "../util/log.ts";
import { McpClient, type McpServerConfig } from "./client.ts";
import { McpHost, mcpToolsFor } from "./tools.ts";
import { approvedMcp } from "./trust.ts";

export interface McpRuntime {
  clients: McpClient[];
  /** 每个 server 的宿主：工具通过它调用，崩溃后自动重启。 */
  hosts: McpHost[];
  tools: Tool[];
  errors: { server: string; message: string }[];
}

export async function connectMcpServers(
  settings: HarnessSettings,
  logger: Logger,
  cwd: string,
  signal?: AbortSignal,
): Promise<McpRuntime> {
  const servers = settings.mcpServers ?? {};
  const clients: McpClient[] = [];
  const hosts: McpHost[] = [];
  const tools: Tool[] = [];
  const errors: { server: string; message: string }[] = [];
  // A later server may still be handshaking when the workspace is released.
  const stop = () => { for (const host of hosts) void host.close(); };
  signal?.addEventListener("abort", stop, { once: true });

  for (const [name, rawConfig] of Object.entries(servers)) {
    if (signal?.aborted) break;
    const cfg = rawConfig as McpServerConfig;
    if (!cfg?.command && !cfg?.url) {
      errors.push({ server: name, message: "missing command or URL" });
      continue;
    }
    try {
      if (!/^[\w.-]+$/.test(name) || name.includes("__")) throw new Error("无效的 MCP 服务名称");
      const connect = async (lifetime?: AbortSignal) => {
        const approval = approvedMcp(cwd, name, cfg);
        const client = await McpClient.connect(name, approval.resolved, logger, lifetime);
        try {
          lifetime?.throwIfAborted();
          return { client, readOnlyHints: approval.readOnlyHints, checkGrant: approval.verify(client.tools) };
        } catch (err) { await client.close(); throw err; }
      };
      const { client, readOnlyHints, checkGrant } = await connect(signal);
      if (signal?.aborted) { await client.close(); break; }
      clients.push(client);
      const host = new McpHost(name, client, async lifetime => (await connect(lifetime)).client, logger, checkGrant);
      hosts.push(host);
      tools.push(...mcpToolsFor(host, client.tools, readOnlyHints));
    } catch (err) {
      if (signal?.aborted) break;
      const message = err instanceof Error ? err.message : String(err);
      errors.push({ server: name, message });
      logger.warn("mcp " + name + " failed: " + message);
    }
  }

  signal?.removeEventListener("abort", stop);
  return { clients, hosts, tools, errors };
}
