import { errorResponse, json } from "./lib/gateway-http.server";
import { handleGatewayRequest, type GatewayDeps } from "./lib/gateway-proxy.server";

// Read the original URL once. A router's decoded splat would decode percent-encoded IDs twice.
export async function serveGateway(request: Request, deps: GatewayDeps = {}): Promise<Response> {
  try {
    const { pathname } = new URL(request.url);
    if (pathname === "/" && request.method === "GET") {
      return json({ status: "ok" });
    }
    const match = /^\/(?:api\/public\/)?v1(?:\/(.*))?$/.exec(pathname);
    if (!match) return errorResponse(404, "not_found", "Not found.");
    return await handleGatewayRequest(request, match[1] ?? "", deps);
  } catch {
    return errorResponse(500, "internal_error", "Service temporarily unavailable.");
  }
}

export default {
  fetch(request: Request, bindings?: Record<string, unknown>) {
    const hostRequest = request as Request & {
      runtime?: { cloudflare?: { env?: Record<string, unknown> } };
    };
    const workerBindings = hostRequest.runtime?.cloudflare?.env;
    const env: Record<string, string | undefined> = {};
    for (const name of ["LOVABLE_API_KEY", "GATEWAY_MAX_JSON_BYTES"]) {
      const value = bindings?.[name] ?? workerBindings?.[name];
      env[name] = typeof value === "string" ? value : process.env[name];
    }
    return serveGateway(request, { env });
  },
};
