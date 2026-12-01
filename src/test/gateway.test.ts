import { beforeEach, describe, expect, it, vi } from "vitest";

import { CATALOG_TTL_MS, resetCatalogCache } from "@/lib/gateway-catalog.server";
import { UPSTREAM_ORIGIN, handleGatewayRequest } from "@/lib/gateway-proxy.server";

import { fixtureKey as TEST_GATEWAY_KEY } from "./credential.setup";
const TEST_UPSTREAM_KEY = "lovable-upstream-secret-token";

const MOCK_CATALOG = {
  object: "list",
  workspace_models: "included",
  data: [
    {
      id: "google/gemini-3.1-flash-lite",
      object: "model",
      owned_by: "google",
      supported_surfaces: ["chat-completions"],
    },
    {
      id: "openai/gpt-6-astra",
      object: "model",
      owned_by: "openai",
      supported_surfaces: ["responses", "chat-completions"],
    },
    {
      id: "anthropic/claude-sonnet-5",
      object: "model",
      owned_by: "anthropic",
      supported_surfaces: ["messages"],
    },
    {
      id: "google/gemini-embedding-2",
      object: "model",
      owned_by: "google",
      supported_surfaces: ["embeddings"],
    },
    {
      id: "openai/gpt-image-2.5-sunburst",
      object: "model",
      owned_by: "openai",
      supported_surfaces: ["image-generation", "image-edit"],
    },
    {
      id: "google/gemini-2.5-flash-tts",
      object: "model",
      owned_by: "google",
      supported_surfaces: ["speech"],
    },
    {
      id: "openai/gpt-transcribe",
      object: "model",
      owned_by: "openai",
      supported_surfaces: ["transcription"],
    },
    {
      id: "google/lyria-3-clip-preview",
      object: "model",
      owned_by: "google",
      supported_surfaces: ["music"],
    },
    {
      id: "google/gemini-omni-1.1-flash",
      object: "model",
      owned_by: "google",
      supported_surfaces: ["videos"],
    },
  ],
};

const BASE_ENV = {
  LOVABLE_API_KEY: TEST_UPSTREAM_KEY,
};

function authHeaders(extra?: Record<string, string>): Record<string, string> {
  return { authorization: `Bearer ${TEST_GATEWAY_KEY}`, ...extra };
}

describe("Lovable AI Gateway HTTP API", () => {
  beforeEach(() => {
    resetCatalogCache();
  });

  it("accepts the fixed key without a deployment-specific password and ignores a legacy override", async () => {
    const req = new Request("http://localhost/v1/models", { headers: authHeaders() });
    const res = await handleGatewayRequest(req, "models", {
      env: { LOVABLE_API_KEY: TEST_UPSTREAM_KEY },
      catalogLoader: async () => MOCK_CATALOG,
    });
    expect(res.status).toBe(200);
    const legacy = "old-deployment-password";
    const denied = await handleGatewayRequest(
      new Request("https://instance.example/v1/models", {
        headers: { authorization: "Bearer " + legacy },
      }),
      "models",
      { env: { ...BASE_ENV, GATEWAY_API_KEY: legacy }, catalogLoader: async () => MOCK_CATALOG },
    );
    expect(denied.status).toBe(401);
  });

  it("returns 401 when API key is missing or wrong and never leaks secrets", async () => {
    const missing = await handleGatewayRequest(
      new Request("http://localhost/v1/models"),
      "models",
      {
        env: BASE_ENV,
        catalogLoader: async () => MOCK_CATALOG,
      },
    );
    expect(missing.status).toBe(401);

    const wrong = await handleGatewayRequest(
      new Request("http://localhost/v1/models", { headers: { authorization: "Bearer wrong-key" } }),
      "models",
      { env: BASE_ENV, catalogLoader: async () => MOCK_CATALOG },
    );
    expect(wrong.status).toBe(401);
    const text = await wrong.text();
    expect(text).not.toContain(TEST_GATEWAY_KEY);
    expect(text).not.toContain(TEST_UPSTREAM_KEY);
  });

  it("caches GET /v1/models for 5 minutes and returns 503 when catalog fails with no valid cache", async () => {
    let now = 1_000_000;
    const loader = vi.fn(async () => MOCK_CATALOG);

    const res1 = await handleGatewayRequest(
      new Request("http://localhost/v1/models", { headers: authHeaders() }),
      "models",
      {
        env: BASE_ENV,
        catalogLoader: loader,
        now: () => now,
      },
    );
    expect(res1.status).toBe(200);
    const body1 = (await res1.json()) as {
      object: string;
      data: Array<{ id: string; supported_surfaces: string[] }>;
    };
    expect(body1.object).toBe("list");
    expect(body1.data.length).toBe(MOCK_CATALOG.data.length);
    expect(loader).toHaveBeenCalledTimes(1);

    now += CATALOG_TTL_MS - 1_000;
    const res2 = await handleGatewayRequest(
      new Request("http://localhost/v1/models", { headers: authHeaders() }),
      "models",
      {
        env: BASE_ENV,
        catalogLoader: loader,
        now: () => now,
      },
    );
    expect(res2.status).toBe(200);
    expect(loader).toHaveBeenCalledTimes(1);

    now += 2_000;
    const failingLoader = vi.fn(async () => {
      throw new Error("upstream down");
    });
    const res3 = await handleGatewayRequest(
      new Request("http://localhost/v1/models", { headers: authHeaders() }),
      "models",
      {
        env: BASE_ENV,
        catalogLoader: failingLoader,
        now: () => now,
      },
    );
    expect(res3.status).toBe(503);
  });

  it("returns surface mismatch hint when model does not support requested endpoint", async () => {
    const fetchMock = vi.fn();
    const req = new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: authHeaders({ "content-type": "application/json" }),
      body: JSON.stringify({
        model: "anthropic/claude-sonnet-5",
        messages: [{ role: "user", content: "hi" }],
      }),
    });

    const res = await handleGatewayRequest(req, "chat/completions", {
      env: BASE_ENV,
      catalogLoader: async () => MOCK_CATALOG,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(res.status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
    const json = (await res.json()) as { error: { code: string; supported_endpoints: string[] } };
    expect(json.error.code).toBe("surface_mismatch");
    expect(json.error.supported_endpoints).toEqual(["POST /v1/messages"]);
  });

  it("accepts x-api-key on POST /v1/messages and strips client credentials before forwarding", async () => {
    let capturedUrl = "";
    let capturedHeaders: Headers | undefined;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      capturedUrl = String(input);
      capturedHeaders = new Headers(init?.headers);
      return new Response(
        JSON.stringify({ id: "msg_1", content: [{ type: "text", text: "ok" }] }),
        {
          status: 200,
          headers: { "content-type": "application/json" },
        },
      );
    });

    const req = new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: {
        "x-api-key": TEST_GATEWAY_KEY,
        "anthropic-version": "2023-06-01",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "anthropic/claude-sonnet-5",
        max_tokens: 16,
        messages: [{ role: "user", content: "hi" }],
      }),
    });

    const res = await handleGatewayRequest(req, "messages", {
      env: BASE_ENV,
      catalogLoader: async () => MOCK_CATALOG,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(res.status).toBe(200);
    expect(capturedUrl).toBe(`${UPSTREAM_ORIGIN}/v1/messages`);
    expect(capturedHeaders?.get("lovable-api-key")).toBe(TEST_UPSTREAM_KEY);
    expect(capturedHeaders?.get("x-api-key")).toBeNull();
    expect(capturedHeaders?.get("authorization")).toBeNull();
    expect(capturedHeaders?.get("anthropic-version")).toBe("2023-06-01");
  });

  it("streams SSE responses, passes client abort signal, and sends generation requests only once", async () => {
    const abortController = new AbortController();
    let observedSignal: AbortSignal | null | undefined;

    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      observedSignal = init?.signal;
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n'),
          );
          controller.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    });

    const req = new Request("http://localhost/v1/chat/completions", {
      method: "POST",
      headers: authHeaders({ "content-type": "application/json" }),
      body: JSON.stringify({
        model: "google/gemini-3.1-flash-lite",
        stream: true,
        messages: [{ role: "user", content: "hi" }],
        tools: [{ type: "function", function: { name: "ping", parameters: { type: "object" } } }],
      }),
      signal: abortController.signal,
    });

    const res = await handleGatewayRequest(req, "chat/completions", {
      env: BASE_ENV,
      catalogLoader: async () => MOCK_CATALOG,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(res.headers.get("cache-control")).toContain("no-transform");
    expect(observedSignal?.aborted).toBe(false);
    abortController.abort();
    expect(observedSignal?.aborted).toBe(true);
    expect(await res.text()).toContain("data: [DONE]");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("preserves upstream 402 and 429 status codes with Retry-After and never retries", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { message: "rate limited" } }), {
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "17" },
        }),
    );

    const req = new Request("http://localhost/v1/responses", {
      method: "POST",
      headers: authHeaders({ "content-type": "application/json" }),
      body: JSON.stringify({ model: "openai/gpt-6-astra", input: "hello" }),
    });

    const res = await handleGatewayRequest(req, "responses", {
      env: BASE_ENV,
      catalogLoader: async () => MOCK_CATALOG,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(res.status).toBe(429);
    expect(res.headers.get("retry-after")).toBe("17");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("supports async video create, poll, and 302 signed content download without leaking upstream key", async () => {
    const calls: Array<{
      url: string;
      headers: Headers;
      credentials: RequestCredentials | undefined;
    }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, headers: new Headers(init?.headers), credentials: init?.credentials });
      if (url.endsWith("/v1/videos/vid_123/content")) {
        return new Response(null, {
          status: 302,
          headers: {
            location: "https://storage.example.com/signed.mp4",
            "x-lovable-aig-run-id": "run_abc",
          },
        });
      }
      if (url === "https://storage.example.com/signed.mp4") {
        return new Response(new Uint8Array([0, 1, 2, 3]), {
          status: 200,
          headers: { "content-type": "video/mp4" },
        });
      }
      return new Response(JSON.stringify({ id: "vid_123", status: "completed" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    const pollRes = await handleGatewayRequest(
      new Request("http://localhost/v1/videos/vid_123", { headers: authHeaders() }),
      "videos/vid_123",
      {
        env: BASE_ENV,
        catalogLoader: async () => MOCK_CATALOG,
        fetchImpl: fetchMock as unknown as typeof fetch,
      },
    );
    expect(pollRes.status).toBe(200);

    const dlRes = await handleGatewayRequest(
      new Request("http://localhost/v1/videos/vid_123/content", { headers: authHeaders() }),
      "videos/vid_123/content",
      {
        env: BASE_ENV,
        catalogLoader: async () => MOCK_CATALOG,
        fetchImpl: fetchMock as unknown as typeof fetch,
      },
    );
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get("content-type")).toBe("video/mp4");
    expect(dlRes.headers.get("x-lovable-aig-run-id")).toBe("run_abc");

    const storageCall = calls.find((c) => c.url === "https://storage.example.com/signed.mp4");
    expect(storageCall?.headers.get("lovable-api-key")).toBeNull();
    expect(storageCall?.credentials).toBe("omit");
  });

  it("forwards multipart/form-data for audio transcriptions and image edits", async () => {
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL) =>
        new Response(JSON.stringify({ text: "hello", url: String(input) }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );

    const form = new FormData();
    form.append("model", "openai/gpt-transcribe");
    form.append("file", new Blob(["fake-audio"], { type: "audio/mpeg" }), "sample.mp3");

    const req = new Request("http://localhost/v1/audio/transcriptions", {
      method: "POST",
      headers: authHeaders(),
      body: form,
    });

    const res = await handleGatewayRequest(req, "audio/transcriptions", {
      env: BASE_ENV,
      catalogLoader: async () => MOCK_CATALOG,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(res.status).toBe(200);
    const data = (await res.json()) as { text: string; url: string };
    expect(data.url).toBe(`${UPSTREAM_ORIGIN}/v1/audio/transcriptions`);
  });
});
