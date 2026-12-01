export const DEFAULT_JSON_BYTES = 8 * 1024 * 1024;
const ERROR_BYTES = 64 * 1024;
const cors = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, OPTIONS",
  "access-control-allow-headers":
    "Authorization, Content-Type, Accept, X-Api-Key, Anthropic-Version, Anthropic-Beta, OpenAI-Beta, Idempotency-Key, Range, If-Range",
  "access-control-expose-headers":
    "Retry-After, Request-Id, X-Request-Id, X-Lovable-AIG-Run-ID, Content-Range, Accept-Ranges, X-RateLimit-Limit-Requests, X-RateLimit-Remaining-Requests, X-RateLimit-Reset-Requests",
};
const metaHeaders = new Set([
  "content-type",
  "content-disposition",
  "content-language",
  "content-range",
  "accept-ranges",
  "etag",
  "last-modified",
  "retry-after",
  "x-request-id",
  "request-id",
  "x-lovable-aig-run-id",
  "openai-processing-ms",
]);

function privateHeaders(): Headers {
  return new Headers({
    "access-control-allow-origin": "*",
    "cache-control": "private, no-store",
    "x-content-type-options": "nosniff",
  });
}

export function preflight(request: Request): Response {
  const headers = new Headers(cors);
  const requested = request.headers.get("access-control-request-headers");
  if (requested) headers.set("access-control-allow-headers", requested);
  headers.set("vary", "Access-Control-Request-Headers");
  return new Response(null, { status: 204, headers });
}

export function json(data: unknown, status = 200, headers = privateHeaders()): Response {
  headers.set("content-type", "application/json; charset=utf-8");
  return new Response(JSON.stringify(data), { status, headers });
}

export function errorResponse(
  status: number,
  code: string,
  message: string,
  extra?: Record<string, unknown>,
  headers?: Headers,
): Response {
  const type =
    status === 401
      ? "authentication_error"
      : status === 503
        ? "service_unavailable"
        : status >= 500
          ? "upstream_error"
          : "invalid_request_error";
  const response = json({ error: { type, code, message, ...extra } }, status, headers);
  if (status === 401) response.headers.set("www-authenticate", "Bearer");
  return response;
}

export function cancelBody(body: ReadableStream<Uint8Array> | null): void {
  if (body) void body.cancel().catch(() => {});
}

// Read at most the limit even when Content-Length is absent. Large media uses a separate streaming path.
export async function readLimited(
  body: ReadableStream<Uint8Array> | null,
  limit: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const reader = body?.getReader();
  if (!reader) return new Uint8Array(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        void reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

export function jsonLimit(value: string | undefined): number {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : DEFAULT_JSON_BYTES;
}

function containsSecret(text: string, secrets: readonly string[]): boolean {
  return secrets.some(
    (secret) => text.includes(secret) || text.includes(JSON.stringify(secret).slice(1, -1)),
  );
}

function responseHeaders(upstream: Headers, secrets: readonly string[]): Headers {
  const headers = privateHeaders();
  headers.set("access-control-expose-headers", cors["access-control-expose-headers"]);
  upstream.forEach((value, name) => {
    if (
      (metaHeaders.has(name) || /^(?:x-ratelimit-|ratelimit-|anthropic-ratelimit-)/.test(name)) &&
      !containsSecret(value, secrets)
    ) {
      headers.set(name, value);
    }
  });
  headers.set("cache-control", "private, no-store, no-transform");
  return headers;
}

export async function relayResponse(
  upstream: Response,
  secrets: readonly string[],
): Promise<Response> {
  const headers = responseHeaders(upstream.headers, secrets);
  if (upstream.status >= 300 && upstream.status < 400 && upstream.status !== 304) {
    cancelBody(upstream.body);
    return errorResponse(
      502,
      "unexpected_redirect",
      "Unexpected upstream redirect.",
      undefined,
      headers,
    );
  }
  const contentType = headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  if (upstream.ok || upstream.status === 304) {
    if (contentType === "text/html" || contentType === "application/xhtml+xml") {
      cancelBody(upstream.body);
      return errorResponse(
        502,
        "unexpected_upstream_html",
        "Upstream returned a web page instead of an API response.",
        undefined,
        headers,
      );
    }
    return new Response(upstream.body, { status: upstream.status, headers });
  }
  if (contentType === "application/json" || contentType.endsWith("+json")) {
    const bytes = await readLimited(upstream.body, ERROR_BYTES);
    if (bytes) {
      try {
        const parsed: unknown = JSON.parse(new TextDecoder().decode(bytes));
        if (!containsSecret(JSON.stringify(parsed), secrets))
          return json(parsed, upstream.status, headers);
      } catch {
        /* Return a bounded, safe API error below. */
      }
    }
  } else {
    cancelBody(upstream.body);
  }
  return errorResponse(
    upstream.status,
    "upstream_error",
    "Upstream rejected the request.",
    undefined,
    headers,
  );
}
