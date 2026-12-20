import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
// Fake Bridge for server tests: advertises start/continue/get_collaboration with the verification
// fields and appends every call's arguments to FAKE_BRIDGE_LOG (one JSON line each).
import { appendFileSync } from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const verification = {
  verificationRole: { type: "string", enum: ["quick", "full", "prePublish", "integration", "preRetire"], description: "upstream role" },
  verificationCommands: { type: "array", items: { type: "string" }, description: "upstream commands" },
};
const tools = [
  { name: "start_collaboration", inputSchema: { type: "object", properties: {
    task: { type: "string" }, mode: { type: "string" }, agents: { type: "array" }, workspace: { type: "string" },
    githubBuilder: { type: "object" }, ...verification,
  } } },
  { name: "continue_collaboration", inputSchema: { type: "object", properties: {
    collaborationId: { type: "string" }, message: { type: "string" }, ...verification,
  } } },
  { name: "get_collaboration", inputSchema: { type: "object", properties: { collaborationId: { type: "string" } } } },
];
const collaborations = {
  "bridge-work": { mode: "work", agents: ["codex", "claude"] },
  "bridge-review": { mode: "review", agents: ["claude", "antigravity", "codex"] },
  "bridge-fable": { mode: "review", agents: ["claude", "antigravity", "codex"], models: { claude: "claude-fable-5-2" } },
  "bridge-local": { mode: "work", agents: ["local", "claude"], models: { claude: "claude-sonnet-5-5" } },
};
const server = new Server({ name: "fake-bridge", version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  appendFileSync(process.env.FAKE_BRIDGE_LOG, `${JSON.stringify({ name: params.name, arguments: params.arguments })}\n`);
  if (params.name === "get_collaboration") {
    const found = collaborations[params.arguments.collaborationId];
    if (!found) return { isError: true, content: [{ type: "text", text: "not found" }] };
    // like Bridge: the compact status view omits models; detail "full" has them
    const { models, ...compact } = found;
    const view = { id: params.arguments.collaborationId, ...(params.arguments.detail === "full" ? found : compact) };
    return { structuredContent: view, content: [{ type: "text", text: JSON.stringify(view) }] };
  }
  const args = params.arguments;
  const run = (args.task || args.message || "").startsWith("slot fixture");
  const job = args.message ? { ...collaborations[args.collaborationId], ...args } : args;
  const result = run ? JSON.parse(execFileSync(process.execPath, [
    fileURLToPath(new URL("../scripts/collaboration-worker.mjs", import.meta.url)), JSON.stringify(job),
  ], { env: { ...process.env, LOCAL_WORKER_RUN: "" }, encoding: "utf8" })) : { ok: true };
  return { structuredContent: result, content: [{ type: "text", text: JSON.stringify(result) }] };
});
await server.connect(new StdioServerTransport());
