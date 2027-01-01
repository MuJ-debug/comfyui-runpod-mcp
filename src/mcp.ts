import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { Env } from "./config";
import { MAX_BASE64_LENGTH } from "./input-images";
import { Lifecycle } from "./lifecycle";
import { tools } from "./tools";

const MAX_REQUEST_BYTES = 288 * 1024;
const MAX_UPLOAD_REQUEST_BYTES = MAX_BASE64_LENGTH + MAX_REQUEST_BYTES;
const tooLarge = () => rpcError(413, -32600, "JSON request exceeds the tool request size limit.");

function rpcError(status: number, code: number, message: string) {
  return Response.json({ jsonrpc: "2.0", error: { code, message }, id: null },
    { status, headers: { "Cache-Control": "no-store" } });
}

export async function handleMcp(request: Request, env: Env) {
  if (request.method !== "POST") {
    return new Response(null, { status: 405, headers: { Allow: "POST", "Cache-Control": "no-store" } });
  }
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("Content-Type") ?? "")) {
    return rpcError(415, -32600, "Content-Type must be application/json.");
  }

  const reader = request.body?.getReader();
  if (!reader) return rpcError(400, -32700, "Missing JSON request body.");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let parsedBody: unknown;
  let size = 0;
  try {
    let json = "";
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > MAX_UPLOAD_REQUEST_BYTES) {
        await reader.cancel().catch(() => {});
        return tooLarge();
      }
      json += decoder.decode(chunk.value, { stream: true });
    }
    parsedBody = JSON.parse(json + decoder.decode());
  } catch {
    await reader.cancel().catch(() => {});
    if (size > MAX_REQUEST_BYTES) return tooLarge();
    return rpcError(400, -32700, "Invalid JSON request body.");
  }
  if (size > MAX_REQUEST_BYTES) {
    const rpc = parsedBody as { method?: unknown; params?: { name?: unknown } } | null;
    if (rpc?.method !== "tools/call" || rpc.params?.name !== "upload_input_image") return tooLarge();
  }

  const server = new McpServer({ name: "comfyui-runpod-mcp", version: "0.1.0" });
  const lifecycle = new Lifecycle(env);
  const context = { env, lifecycle };
  function register<S extends z.ZodObject>(
    name: string, schema: S, description: string,
    handle: (toolContext: typeof context, input: z.output<S>) => Promise<Record<string, unknown>>,
  ) {
    // Widen at the SDK boundary so its conditional ToolCallback type resolves.
    const inputSchema: z.ZodObject = schema;
    server.registerTool(name, { description, inputSchema }, async (value): Promise<CallToolResult> => {
      try {
        // The SDK parsed this value with the same schema used to type the handler.
        const data = await handle(context, value as z.output<S>);
        return { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data };
      } catch (error) {
        const message = error instanceof z.ZodError
          ? `Invalid tool, workflow, or upstream data (${error.issues[0]?.path.join(".") || "schema"}).`
          : error instanceof Error ? error.message : "Operation failed.";
        return { content: [{ type: "text", text: message }], isError: true };
      }
    });
  }

  // Pair each schema with its own handler so its parsed inputs stay type-checked.
  register("list_workflows", tools.list_workflows.schema, tools.list_workflows.description, tools.list_workflows.handle);
  register("get_preset", tools.get_preset.schema, tools.get_preset.description, tools.get_preset.handle);
  register("save_workflow", tools.save_workflow.schema, tools.save_workflow.description, tools.save_workflow.handle);
  register("save_profile", tools.save_profile.schema, tools.save_profile.description, tools.save_profile.handle);
  register("start_comfyui", tools.start_comfyui.schema, tools.start_comfyui.description, tools.start_comfyui.handle);
  register("get_status", tools.get_status.schema, tools.get_status.description, tools.get_status.handle);
  register("keep_alive", tools.keep_alive.schema, tools.keep_alive.description, tools.keep_alive.handle);
  register("submit_generation", tools.submit_generation.schema, tools.submit_generation.description, tools.submit_generation.handle);
  register("upload_input_image", tools.upload_input_image.schema, tools.upload_input_image.description, tools.upload_input_image.handle);
  register("get_generation_result", tools.get_generation_result.schema, tools.get_generation_result.description, tools.get_generation_result.handle);
  register("download_model_to_r2", tools.download_model_to_r2.schema, tools.download_model_to_r2.description, tools.download_model_to_r2.handle);
  register("pull_from_r2", tools.pull_from_r2.schema, tools.pull_from_r2.description, tools.pull_from_r2.handle);
  register("sync_to_r2", tools.sync_to_r2.schema, tools.sync_to_r2.description, tools.sync_to_r2.handle);
  register("open_webui_url", tools.open_webui_url.schema, tools.open_webui_url.description, tools.open_webui_url.handle);
  register("stop_comfyui", tools.stop_comfyui.schema, tools.stop_comfyui.description, tools.stop_comfyui.handle);

  const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
  await server.connect(transport);
  try {
    const response = await transport.handleRequest(request, { parsedBody });
    const headers = new Headers(response.headers);
    headers.set("Cache-Control", "no-store");
    return new Response(response.body, { status: response.status, headers });
  } finally {
    await server.close();
  }
}
