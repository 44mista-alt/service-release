import { createHash, timingSafeEqual } from "node:crypto";
import { Buffer } from "node:buffer";
import { gatewayKeySha256 } from "./gateway-key.server";
import {
  UPSTREAM_ORIGIN,
  POST_SURFACES,
  getModelCatalog,
  supportedEndpoints,
  type CatalogLoader,
  type CachedCatalog,
} from "./gateway-catalog.server";
import {
  cancelBody,
  errorResponse,
  json,
  jsonLimit,
  preflight,
  readLimited,
  relayResponse,
} from "./gateway-http.server";

export { UPSTREAM_ORIGIN };
export interface GatewayDeps {
  fetchImpl?: typeof fetch;
  catalogLoader?: CatalogLoader;
  env?: Record<string, string | undefined>;
  now?: () => number;
}

const expectedKeyDigest = Buffer.from(gatewayKeySha256, "hex");

function authenticatedKey(request: Request, isMessages: boolean): string | null {
  const bearer = /^Bearer\s+(.+)$/i.exec(request.headers.get("authorization") ?? "")?.[1]?.trim();
  const candidate = bearer ?? (isMessages ? request.headers.get("x-api-key")?.trim() : null);
  if (!candidate) return null;
  const actual = createHash("sha256").update(candidate).digest();
  return timingSafeEqual(actual, expectedKeyDigest) ? candidate : null;
}

function decodeId(segment: string): string | undefined {
  try {
    const id = decodeURIComponent(segment);
    if (id && id !== "." && id !== ".." && !/\p{Cc}/u.test(id)) return id;
  } catch {
    /* Malformed URL encoding is a client error. */
  }
  return undefined;
}

function missingModel(): Response {
  return errorResponse(
    404,
    "model_not_found",
    "Model is not in this workspace. See GET /v1/models.",
  );
}

async function generationBody(
  request: Request,
  surface: string,
  catalog: CachedCatalog,
  limit: number,
): Promise<BodyInit | Response> {
  const header = request.headers.get("content-type") ?? "";
  const mediaType = header.split(";", 1)[0]?.trim().toLowerCase();
  if (
    mediaType === "multipart/form-data" &&
    (surface === "image-edit" || surface === "transcription")
  ) {
    if (!catalog.supportedSurfaces.has(surface)) {
      return errorResponse(
        404,
        "surface_not_enabled",
        "No workspace model supports this endpoint.",
      );
    }
    if (!request.body || !/;\s*boundary\s*=\s*(?:"[^"]+"|[^;\s]+)/i.test(header)) {
      return errorResponse(
        400,
        "invalid_multipart",
        "Multipart uploads require a body and a boundary.",
      );
    }
    // The model field can follow a large file. The official upstream validates it during streaming.
    return request.body;
  }
  if (mediaType !== "application/json" && !mediaType?.endsWith("+json")) {
    return errorResponse(
      415,
      "unsupported_media_type",
      "Use application/json, or multipart/form-data on an upload endpoint.",
    );
  }
  const tooLarge = () =>
    errorResponse(
      413,
      "body_too_large",
      "JSON request exceeds the configured " + limit + " byte limit.",
    );
  if (Number(request.headers.get("content-length")) > limit) {
    cancelBody(request.body);
    return tooLarge();
  }
  let bytes: Uint8Array<ArrayBuffer> | null;
  try {
    bytes = await readLimited(request.body, limit);
  } catch {
    return errorResponse(
      request.signal.aborted ? 499 : 400,
      "incomplete_request",
      "Request body was interrupted.",
    );
  }
  if (!bytes) return tooLarge();
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return errorResponse(400, "invalid_json", "Invalid JSON request body.");
  }
  const model = body && typeof body === "object" && "model" in body ? body.model : null;
  if (typeof model !== "string" || !model.trim()) {
    return errorResponse(400, "model_required", "A non-empty model ID is required.");
  }
  const entry = catalog.byId.get(model);
  if (!entry) return missingModel();
  if (!entry.supported_surfaces.includes(surface)) {
    const endpoints = supportedEndpoints(entry.supported_surfaces);
    return errorResponse(
      400,
      "surface_mismatch",
      endpoints.length
        ? "Use one of these endpoints for this model: " + endpoints.join(", ")
        : "This model has no supported HTTP inference endpoint.",
      {
        model,
        requested_surface: surface,
        supported_surfaces: entry.supported_surfaces,
        supported_endpoints: endpoints,
      },
    );
  }
  // Validate only the model, forward the actual bytes. This keeps all tool arguments and provider extensions intact.
  return bytes;
}

const requestHeaderNames = [
  "content-type",
  "accept",
  "anthropic-version",
  "anthropic-beta",
  "openai-beta",
  "idempotency-key",
];
const rangeHeaderNames = ["range", "if-range"];

function selectHeaders(source: Headers, names: readonly string[]): Headers {
  const headers = new Headers();
  for (const name of names) {
    const value = source.get(name);
    if (value !== null) headers.set(name, value);
  }
  return headers;
}

async function forward(
  request: Request,
  path: string,
  fetchImpl: typeof fetch,
  upstreamKey: string,
  password: string,
  body?: BodyInit,
  download = false,
): Promise<Response> {
  const headers = selectHeaders(
    request.headers,
    download ? [...requestHeaderNames, ...rangeHeaderNames] : requestHeaderNames,
  );
  headers.set("Lovable-API-Key", upstreamKey);
  const init: RequestInit & { duplex?: "half" } = {
    method: request.method,
    headers,
    redirect: "manual",
    credentials: "omit",
    signal: request.signal,
  };
  if (body !== undefined) {
    init.body = body;
    if (body instanceof ReadableStream) init.duplex = "half";
  }
  const secrets = [upstreamKey, password];
  try {
    const target = new URL("/v1/" + path, UPSTREAM_ORIGIN);
    target.search = new URL(request.url).search;
    for (const name of ["__lovable_token", "__lovable_receipt", "api_key", "access_token"]) {
      if (target.searchParams.has(name)) target.searchParams.delete(name);
    }
    const upstream = await fetchImpl(target.toString(), init);
    if (!download || upstream.status !== 302) return await relayResponse(upstream, secrets);

    // Only the authenticated gateway may select a storage URL. Never relay client or gateway credentials to storage.
    cancelBody(upstream.body);
    const location = upstream.headers.get("location");
    let signed: URL;
    try {
      signed = new URL(location ?? "");
    } catch {
      return errorResponse(502, "invalid_redirect", "Invalid upstream download URL.");
    }
    if (signed.protocol !== "https:" || signed.username || signed.password) {
      return errorResponse(502, "invalid_redirect", "Invalid upstream download URL.");
    }
    const stored = await fetchImpl(signed.toString(), {
      method: "GET",
      headers: selectHeaders(request.headers, rangeHeaderNames),
      redirect: "manual",
      credentials: "omit",
      signal: request.signal,
    });
    const response = await relayResponse(stored, secrets);
    const runId = upstream.headers.get("x-lovable-aig-run-id");
    if (runId && !secrets.some((s) => runId.includes(s)))
      response.headers.set("x-lovable-aig-run-id", runId);
    return response;
  } catch {
    if (request.signal.aborted) return errorResponse(499, "client_closed", "Client disconnected.");
    return errorResponse(502, "upstream_fetch_failed", "Could not complete the upstream request.");
  }
}

export async function handleGatewayRequest(
  request: Request,
  rawSubpath: string,
  deps: GatewayDeps = {},
): Promise<Response> {
  if (request.method === "OPTIONS") return preflight(request);
  const env = deps.env ?? process.env;
  const path = rawSubpath.replace(/^\/+|\/+$/g, "");
  const isPost = request.method === "POST";
  const password = authenticatedKey(request, isPost && path === "messages");
  if (!password) {
    return errorResponse(401, "invalid_api_key", "Invalid or missing API key.");
  }
  if (request.signal.aborted) return errorResponse(499, "client_closed", "Client disconnected.");
  const isGet = request.method === "GET";
  const surface = isPost ? POST_SURFACES.get(path) : undefined;
  const modelRoute = isGet && (path === "models" || path.startsWith("models/"));
  const video = isGet ? /^videos\/([^/]+)(\/content)?$/.exec(path) : null;
  if (!surface && !modelRoute && !video)
    return errorResponse(404, "unsupported_endpoint", "Unsupported gateway endpoint.");

  const upstreamKey = env["LOVABLE_API_KEY"]?.trim();
  if (!upstreamKey)
    return errorResponse(503, "upstream_not_configured", "Upstream AI service is not configured.");
  const fetchImpl = deps.fetchImpl ?? fetch;
  if (video?.[1]) {
    const id = decodeId(video[1]);
    if (!id) return errorResponse(400, "invalid_id", "Invalid video ID.");
    return forward(
      request,
      "videos/" + encodeURIComponent(id) + (video[2] ?? ""),
      fetchImpl,
      upstreamKey,
      password,
      undefined,
      Boolean(video[2]),
    );
  }
  let catalog: CachedCatalog;
  try {
    catalog = await getModelCatalog(upstreamKey, deps.catalogLoader, deps.now);
  } catch {
    const error = errorResponse(
      503,
      "catalog_unavailable",
      "Workspace model catalog is temporarily unavailable.",
    );
    error.headers.set("retry-after", "3");
    return error;
  }
  if (request.signal.aborted) return errorResponse(499, "client_closed", "Client disconnected.");
  if (modelRoute) {
    if (path === "models") return json(catalog.payload);
    if (path === "models/schema") {
      const model = new URL(request.url).searchParams.get("model");
      if (!model) return errorResponse(400, "model_required", "Provide a model query parameter.");
      if (!catalog.byId.has(model)) return missingModel();
      return forward(request, path, fetchImpl, upstreamKey, password);
    }
    const id = decodeId(path.slice("models/".length));
    if (!id) return errorResponse(400, "invalid_id", "Invalid model ID.");
    const entry = catalog.byId.get(id);
    return entry ? json(entry) : missingModel();
  }
  if (!surface) return errorResponse(404, "unsupported_endpoint", "Unsupported gateway endpoint.");
  const body = await generationBody(
    request,
    surface,
    catalog,
    jsonLimit(env["GATEWAY_MAX_JSON_BYTES"]),
  );
  if (body instanceof Response) return body;
  if (request.signal.aborted) return errorResponse(499, "client_closed", "Client disconnected.");
  return forward(request, path, fetchImpl, upstreamKey, password, body);
}
