import { authorized } from "./auth";
import type { Env } from "./config";
import { handleMcp } from "./mcp";

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/health" && request.method === "GET") {
      return Response.json({ status: "ok" }, { headers: { "Cache-Control": "no-store" } });
    }
    if (url.pathname !== "/mcp") return new Response("Not found", { status: 404 });
    if (!await authorized(request.headers.get("Authorization"), env.MCP_AUTH_TOKEN)) {
      return new Response("Unauthorized", { status: 401,
        headers: { "WWW-Authenticate": 'Bearer realm="comfyui-runpod-mcp"', "Cache-Control": "no-store" } });
    }
    const origin = request.headers.get("Origin");
    const allowed = env.MCP_ALLOWED_ORIGINS?.split(",").map((value) => value.trim());
    if (origin !== null && origin !== url.origin && !allowed?.includes(origin)) {
      return new Response("Forbidden origin", { status: 403, headers: { "Cache-Control": "no-store" } });
    }
    try {
      return await handleMcp(request, env);
    } catch {
      return Response.json({ jsonrpc: "2.0", error: { code: -32603, message: "MCP request failed." }, id: null },
        { status: 500, headers: { "Cache-Control": "no-store" } });
    }
  },
};
