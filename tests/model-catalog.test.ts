import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createServer, type RequestListener } from "node:http";
import { mkdtempSync, existsSync, rmSync, readFileSync } from "node:fs";
import path from "node:path";
import os from "node:os";
import { ModelCatalog, modelsEndpoint } from "../src/providers/modelCatalog.ts";
import { startServer } from "../src/server/app.ts";
import { Session } from "../src/core/session.ts";
import { MockProvider } from "../src/providers/mock.ts";
import { Logger } from "../src/util/log.ts";
import { emptyRuleSet } from "../src/permissions/rules.ts";
import { userSecretsPath, workspaceSettingsPath, readAppConfig } from "../src/core/configStore.ts";

async function listen(t: TestContext, handler: RequestListener) {
  const server = createServer(handler);
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return "http://127.0.0.1:" + address.port;
}

test("catalog: builds provider endpoints without query credentials or plaintext remote connections", () => {
  assert.equal(modelsEndpoint("deepseek", "").href, "https://api.deepseek.com/v1/models");
  assert.equal(modelsEndpoint("anthropic", "").href, "https://api.anthropic.com/v1/models");
  assert.equal(modelsEndpoint("anthropic", "https://example.org/v1/").pathname, "/v1/models");
  assert.throws(() => modelsEndpoint("openai", "https://example.org?key=private"));
  assert.throws(() => modelsEndpoint("compatible", "http://example.org"));
  assert.throws(() => modelsEndpoint("mock", ""));
});

test("catalog: Anthropic uses versioned headers, paging, deduplication and display names", async t => {
  const paths: string[] = [];
  const base = await listen(t, (req, res) => {
    paths.push(req.url!);
    assert.equal(req.headers["x-api-key"], "sample-key");
    assert.equal(req.headers.authorization, undefined);
    assert.ok(req.headers["anthropic-version"]);
    res.end(JSON.stringify(paths.length === 1
      ? { data: [{ id: "a", display_name: "First" }], has_more: true, last_id: "a" }
      : { data: [{ id: "a" }, { id: "b", max_input_tokens: 200000, max_output_tokens: 1024 }] }));
  });
  const result = await new ModelCatalog().list("anthropic", modelsEndpoint("anthropic", base), "sample-key", false);
  assert.deepEqual(paths, ["/v1/models?limit=100", "/v1/models?limit=100&after_id=a"]);
  assert.equal(result.models.length, 2);
  assert.equal(result.models[0].name, "First");
  assert.equal(result.models[1].recommended.maxTokens, 1024);
});

test("catalog: HTTP preview, cache isolation, refresh, persistence and endpoint binding", async t => {
  const oldHome = process.env.HARNESS_HOME;
  const root = mkdtempSync(path.join(os.tmpdir(), "jys-model-catalog-"));
  process.env.HARNESS_HOME = path.join(root, "home");
  const calls: string[] = [];
  const endpoint = await listen(t, (req, res) => {
    calls.push(req.url!);
    const key = req.headers.authorization?.slice(7);
    assert.ok(key);
    if (req.url === "/redirect/models") return res.writeHead(302, { Location: "/unexpected" }).end();
    if (req.url === "/denied/models") return res.writeHead(401).end("secret: " + key);
    res.end(JSON.stringify({ data: [
      { id: "deepseek-flash", name: "Flash", context_window: 1_048_576, max_output_tokens: 393_216,
        input_modalities: ["text", "image"], effort: { supported_levels: ["low", "high"], default_level: "high" } },
      { id: "custom", context_length: 8192, top_provider: { max_completion_tokens: 1500 } },
      { id: "unknown" }, { id: "image-only", output_modalities: ["image"] }, { id: "unknown" },
      { id: key }, { id: "" },
    ] }));
  });
  const logger = new Logger("error");
  const session = new Session({ workspaceRoot: root, provider: new MockProvider([]), model: "mock-1",
    rules: emptyRuleSet(), settings: {}, logger, approve: async () => "deny" });
  await session.init();
  const server = await startServer({ session, port: 0, providerId: "mock", logger, autoApprove: true,
    buildProvider: cfg => ({ provider: new MockProvider([], cfg.model), model: cfg.model, note: "fixture" }) });
  t.after(async () => {
    await server.close();
    if (oldHome === undefined) delete process.env.HARNESS_HOME;
    else process.env.HARNESS_HOME = oldHome;
    rmSync(root, { recursive: true, force: true, maxRetries: 4 });
  });
  const post = async (route: string, body: object, status = 200) => {
    const response = await fetch(server.url + "api/config" + route, { method: "POST",
      headers: { "content-type": "application/json" }, body: JSON.stringify({ session: session.sessionId, ...body }) });
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    return data;
  };
  const base = { provider: "compatible", baseUrl: endpoint + "/v1/" };
  const preview = { ...base, apiKey: "fixture-private-value" };
  const result = await post("/models", preview);
  assert.deepEqual(calls, ["/v1/models"]);
  assert.equal(result.models.length, 3);
  assert.equal(result.models[0].recommended.maxTokens, 1500);
  assert.equal(result.models[2].contextWindow, undefined);
  const flash = result.models[1];
  assert.equal(flash.contextWindow, 1_048_576);
  assert.equal(flash.maxOutputTokens, 393_216);
  assert.deepEqual(flash.recommended, { contextWindow: 1_048_576,
    maxTokens: 32_768, reasoningEffort: "high" });
  assert.ok(!JSON.stringify(result).includes(preview.apiKey));
  assert.ok(!existsSync(userSecretsPath()) && !existsSync(workspaceSettingsPath(root)));
  assert.equal((await post("/models", preview)).cached, true);
  assert.equal((await post("/models", { ...preview, refresh: true })).cached, false);
  assert.equal((await post("/models", { ...preview, apiKey: "different-key" })).cached, false);
  assert.equal(calls.length, 3);
  await post("", { ...preview, model: flash.id, ...flash.recommended });
  assert.equal(session.contextWindow, 1_048_576);
  assert.equal(session.compaction.softLimit, 943_718);
  assert.equal(readAppConfig({ workspaceRoot: root }).behavior.maxTokens, 32_768);
  assert.ok(!readFileSync(workspaceSettingsPath(root), "utf8").includes(preview.apiKey));
  assert.equal((await post("/models", base)).cached, true);
  await post("/models", { ...base, baseUrl: endpoint + "/changed" }, 400);
  assert.equal(calls.length, 3);
  const denied = await post("/models", { ...preview, baseUrl: endpoint + "/denied" }, 400);
  assert.match(denied.error, /401/);
  assert.ok(!denied.error.includes(preview.apiKey));
  await post("/models", { ...preview, baseUrl: endpoint + "/redirect" }, 400);
  assert.ok(!calls.includes("/unexpected"));
  await post("/models", { ...preview, session: "closed" }, 404);
});
