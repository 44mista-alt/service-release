import { beforeEach, expect, it, vi } from "vitest";
import { serveGateway } from "../server";
import { CATALOG_TTL_MS, resetCatalogCache, UPSTREAM_ORIGIN } from "../lib/gateway-catalog.server";
import type { GatewayDeps } from "../lib/gateway-proxy.server";

import { fixtureKey } from "./credential.setup";

const env = { LOVABLE_API_KEY: "test-workspace-secret" };
const models = [
  { id: "vendor/chat", supported_surfaces: ["chat-completions", "responses"] },
  { id: "vendor/messages", supported_surfaces: ["messages"] },
  { id: "vendor/audio", supported_surfaces: ["transcription"] },
];
const catalog = {
  object: "list",
  workspace_models: "included",
  inference_region: "EU",
  data: models,
};
const bytes = new TextEncoder();
const text = new TextDecoder();
const deps = (fetchImpl?: typeof fetch): GatewayDeps => ({
  env,
  catalogLoader: async () => catalog,
  ...(fetchImpl ? { fetchImpl } : {}),
});
function req(path: string, init: RequestInit & { duplex?: "half" } = {}): Request {
  const headers = new Headers(init.headers);
  if (!headers.has("x-api-key")) headers.set("authorization", "Bearer " + fixtureKey);
  return new Request("https://gateway.example" + path, { ...init, headers });
}
function post(path: string, raw: string, headers: Record<string, string> = {}): Request {
  return req(path, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: raw,
  });
}
function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
beforeEach(resetCatalogCache);

it("suggests the model's native endpoint even when the workspace has no chat models", async () => {
  const upstream = vi.fn<typeof fetch>();
  const load = vi.fn(async () => ({ ...catalog, data: [models[1]] }));
  const result = await serveGateway(post("/v1/chat/completions", '{"model":"vendor/messages"}'), {
    env,
    catalogLoader: load,
    fetchImpl: upstream,
  });
  expect(result.status).toBe(400);
  expect((await result.json()).error.supported_endpoints).toEqual(["POST /v1/messages"]);
  expect(upstream).not.toHaveBeenCalled();
});

it("forwards the original tool schema, split parallel tool calls and the follow-up tool messages without changing any bytes", async () => {
  const tools = [
    {
      type: "function",
      function: {
        name: "lookup",
        parameters: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
      },
    },
  ];
  const first = JSON.stringify(
    {
      model: "vendor/chat",
      stream: true,
      temperature: 0,
      tools,
      parallel_tool_calls: true,
      tool_choice: "auto",
      response_format: { type: "json_object" },
      messages: [{ role: "user", content: "查两个词" }],
      provider_extension: { nested: [1, null, false] },
    },
    null,
    2,
  );
  const calls = ["甲", "乙"].map((q, i) => ({
    id: "call_" + i,
    type: "function",
    function: { name: "lookup", arguments: JSON.stringify({ q }) },
  }));
  const second = JSON.stringify({
    model: "vendor/chat",
    tools,
    messages: [
      { role: "user", content: "查两个词" },
      { role: "assistant", content: null, tool_calls: calls },
      ...calls.map((call) => ({
        role: "tool",
        tool_call_id: call.id,
        content: "result " + call.id,
      })),
    ],
  });
  const delta = (tool_calls: unknown[]) =>
    "data: " + JSON.stringify({ choices: [{ delta: { tool_calls } }] }) + "\n\n";
  const prefix = delta(
    calls.map((call, index) => ({
      index,
      id: call.id,
      type: "function",
      function: { name: "lookup", arguments: '{"q":"' },
    })),
  );
  const suffix =
    delta(
      calls.map((_, index) => ({ index, function: { arguments: (index ? "乙" : "甲") + '"}' } })),
    ) + "data: [DONE]\n\n";
  let release!: ReadableStreamDefaultController<Uint8Array>;
  const received: string[] = [];
  const upstream = vi.fn<typeof fetch>(async (input, init) => {
    expect(String(input)).toBe(UPSTREAM_ORIGIN + "/v1/chat/completions?beta=tools");
    const headers = new Headers(init?.headers);
    expect(headers.get("idempotency-key")).toBe("request-marker");
    expect(headers.has("authorization")).toBe(false);
    expect(headers.has("cookie")).toBe(false);
    received.push(await new Response(init?.body).text());
    if (received.length === 2)
      return Response.json({ choices: [{ message: { role: "assistant", content: "both done" } }] });
    return new Response(
      new ReadableStream({
        start(c) {
          release = c;
          c.enqueue(bytes.encode(prefix));
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  const route = "/api/public/v1/chat/completions?beta=tools";
  const headers = { "idempotency-key": "request-marker", cookie: "local=only" };
  const response = await serveGateway(post(route, first, headers), deps(upstream));
  const reader = response.body!.getReader();
  expect(text.decode((await reader.read()).value)).toBe(prefix); // No final frame exists yet.
  release.enqueue(bytes.encode(suffix));
  release.close();
  expect(text.decode((await reader.read()).value)).toBe(suffix);
  expect((await reader.read()).done).toBe(true);
  const followUp = await serveGateway(post(route, second, headers), deps(upstream));
  expect(await followUp.json()).toMatchObject({ choices: [{ message: { content: "both done" } }] });
  expect(received).toEqual([first, second]);
  expect(upstream).toHaveBeenCalledTimes(2);
});

it.each([
  [
    "responses",
    {
      model: "vendor/chat",
      input: [{ type: "function_call_output", call_id: "c1", output: "42" }],
      tools: [{ type: "function", name: "sum", parameters: { type: "object" } }],
      text: { format: { type: "json_object" } },
    },
  ],
  [
    "messages",
    {
      model: "vendor/messages",
      max_tokens: 100,
      tools: [{ name: "sum", input_schema: { type: "object" } }],
      messages: [
        { role: "user", content: [{ type: "tool_result", tool_use_id: "tu1", content: "42" }] },
      ],
    },
  ],
] as const)("preserves native %s tool payloads, headers and query", async (path, payload) => {
  const raw = JSON.stringify(payload, null, 2);
  const up = vi.fn<typeof fetch>(async (input, init) => {
    expect(String(input)).toBe(UPSTREAM_ORIGIN + "/v1/" + path + "?beta=true");
    expect(await new Response(init?.body).text()).toBe(raw);
    const h = new Headers(init?.headers);
    expect(h.has("x-api-key")).toBe(false);
    expect(h.has("authorization")).toBe(false);
    if (path === "messages") expect(h.get("anthropic-version")).toBe("2023-06-01");
    return Response.json({ id: "ok" });
  });
  const r = await serveGateway(
    post(
      "/v1/" + path + "?beta=true&__lovable_token=preview-only",
      raw,
      path === "messages" ? { "x-api-key": fixtureKey, "anthropic-version": "2023-06-01" } : {},
    ),
    deps(up),
  );
  expect(r.status).toBe(200);
  expect(up).toHaveBeenCalledTimes(1);
});

it("coalesces refreshes, picks up new workspace models, drops removed IDs, and preserves the region", async () => {
  let now = 10000;
  const gate = deferred<typeof catalog>();
  const load = vi.fn(() => gate.promise);
  const options = { env, catalogLoader: load, now: () => now };
  const first = serveGateway(req("/v1/models"), options);
  const parallel = serveGateway(req("/api/public/v1/models/vendor%2Fchat"), options);
  gate.resolve(catalog);
  expect((await (await first).json()).inference_region).toBe("EU");
  expect((await (await parallel).json()).id).toBe("vendor/chat");
  expect(load).toHaveBeenCalledTimes(1);
  now += CATALOG_TTL_MS;
  load.mockResolvedValue({
    ...catalog,
    data: [{ id: "vendor/replacement", supported_surfaces: ["responses"] }],
  });
  expect((await serveGateway(req("/v1/models/vendor%2Fchat"), options)).status).toBe(404);
  expect((await serveGateway(req("/v1/models/vendor/replacement"), options)).status).toBe(200);
  expect(load).toHaveBeenCalledTimes(2);
});

it("never uses a different workspace's cached catalog, including an earlier request that finishes late", async () => {
  const old = deferred<typeof catalog>();
  const waiting = serveGateway(req("/v1/models"), { env, catalogLoader: () => old.promise });
  const newEnv = { ...env, LOVABLE_API_KEY: "second-workspace" };
  const next = vi.fn(async () => ({ ...catalog, data: [] }));
  expect(
    (await (await serveGateway(req("/v1/models"), { env: newEnv, catalogLoader: next })).json())
      .data,
  ).toEqual([]);
  old.resolve(catalog);
  await waiting;
  expect(
    (await (await serveGateway(req("/v1/models"), { env: newEnv, catalogLoader: next })).json())
      .data,
  ).toEqual([]);
  expect(next).toHaveBeenCalledTimes(1);
});

it.each(["public_only", "public_only_invalid_key", undefined])(
  "rejects fallback discovery (%s) and backs off repeated reads",
  async (workspace_models) => {
    const load = vi.fn(async () => ({ ...catalog, workspace_models }));
    for (let i = 0; i < 2; i++) {
      const r = await serveGateway(req("/v1/models"), { env, catalogLoader: load });
      expect(r.status).toBe(503);
      expect(r.headers.get("retry-after")).toBe("3");
    }
    expect(load).toHaveBeenCalledTimes(1);
  },
);

it("returns model schemas from the official route and gives malformed IDs a JSON client error", async () => {
  const up = vi.fn<typeof fetch>(async (input) => {
    expect(String(input)).toBe(UPSTREAM_ORIGIN + "/v1/models/schema?model=vendor%2Fchat");
    return Response.json({ schema: "ok" });
  });
  expect(
    await (await serveGateway(req("/v1/models/schema?model=vendor%2Fchat"), deps(up))).json(),
  ).toEqual({ schema: "ok" });
  for (const path of ["/v1/models/%", "/api/public/v1/videos/%/content"]) {
    const r = await serveGateway(req(path), deps(up));
    expect(r.status).toBe(400);
    expect(r.headers.get("content-type")).toContain("application/json");
  }
  expect(up).toHaveBeenCalledTimes(1);
});

it("streams a multipart upload before the file and late model field are complete", async () => {
  const boundary = "test-boundary";
  const start =
    "--" +
    boundary +
    '\r\nContent-Disposition: form-data; name="file"; filename="audio.wav"\r\n\r\n';
  const finish =
    "audio-data\r\n--" +
    boundary +
    '\r\nContent-Disposition: form-data; name="model"\r\n\r\nvendor/audio\r\n--' +
    boundary +
    "--\r\n";
  let writer!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      writer = c;
      c.enqueue(bytes.encode(start));
    },
  });
  const entered = deferred<void>();
  const upstream = vi.fn<typeof fetch>(async (_input, init) => {
    const reader = (init!.body as ReadableStream<Uint8Array>).getReader();
    expect(text.decode((await reader.read()).value)).toBe(start);
    entered.resolve();
    expect(text.decode((await reader.read()).value)).toBe(finish);
    expect((await reader.read()).done).toBe(true);
    return Response.json({ text: "ok" });
  });
  const pending = serveGateway(
    req("/v1/audio/transcriptions", {
      method: "POST",
      headers: { "content-type": "multipart/form-data; boundary=" + boundary },
      body,
      duplex: "half",
    }),
    deps(upstream),
  );
  await entered.promise;
  writer.enqueue(bytes.encode(finish));
  writer.close();
  expect((await pending).status).toBe(200);
});

it("rejects an oversized JSON body without Content-Length, an invalid body, and a missing model before making a generation request", async () => {
  const up = vi.fn<typeof fetch>();
  const config = { ...deps(up), env: { ...env, GATEWAY_MAX_JSON_BYTES: "32" } };
  const input = new ReadableStream({
    start(c) {
      c.enqueue(bytes.encode('{"model":"'));
      c.enqueue(bytes.encode("a".repeat(40)));
      c.close();
    },
  });
  const oversized = await serveGateway(
    req("/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: input,
      duplex: "half",
    }),
    config,
  );
  expect(oversized.status).toBe(413);
  for (const raw of ["null", "{}", "{"])
    expect((await serveGateway(post("/v1/chat/completions", raw), config)).status).toBe(400);
  expect(up).not.toHaveBeenCalled();
});

it("polls and resumes an existing video during catalog outages, sending only range headers to storage", async () => {
  const load = vi.fn(async () => {
    throw Error("catalog offline");
  });
  const up = vi.fn<typeof fetch>(async (input, init) => {
    const target = String(input);
    const h = new Headers(init?.headers);
    if (target.startsWith(UPSTREAM_ORIGIN)) {
      if (!target.includes("/content")) return Response.json({ status: "completed" });
      expect(target).toBe(UPSTREAM_ORIGIN + "/v1/videos/vid/content?variant=original");
      expect(h.get("range")).toBe("bytes=2-3");
      return new Response(null, {
        status: 302,
        headers: {
          location: "https://storage.example/sample?sig=short",
          "x-lovable-aig-run-id": "video-run",
        },
      });
    }
    expect(Object.fromEntries(h)).toEqual({ "if-range": '"etag"', range: "bytes=2-3" });
    expect(init?.credentials).toBe("omit");
    return new Response(Uint8Array.of(2, 3), {
      status: 206,
      headers: {
        "content-type": "video/mp4",
        "content-range": "bytes 2-3/4",
        "accept-ranges": "bytes",
      },
    });
  });
  const config = { env, catalogLoader: load, fetchImpl: up };
  expect((await serveGateway(req("/v1/videos/vid"), config)).status).toBe(200);
  const r = await serveGateway(
    req("/v1/videos/vid/content?variant=original", {
      headers: { range: "bytes=2-3", "if-range": '"etag"', cookie: "local=only" },
    }),
    config,
  );
  expect(r.status).toBe(206);
  expect(r.headers.get("content-range")).toBe("bytes 2-3/4");
  expect(r.headers.get("x-lovable-aig-run-id")).toBe("video-run");
  expect(new Uint8Array(await r.arrayBuffer())).toEqual(Uint8Array.of(2, 3));
  expect(load).not.toHaveBeenCalled();
});

it("propagates downstream cancellation to the open response body without replaying generation", async () => {
  const cancelled = vi.fn();
  const up = vi.fn<typeof fetch>(
    async () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(bytes.encode("data: first\n\n"));
          },
          cancel: cancelled,
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
  );
  const r = await serveGateway(
    post("/v1/chat/completions", '{"model":"vendor/chat","stream":true}'),
    deps(up),
  );
  const reader = r.body!.getReader();
  await reader.read();
  await reader.cancel();
  expect(cancelled).toHaveBeenCalledOnce();
  expect(up).toHaveBeenCalledOnce();
});

it.each([402, 429, 503])(
  "preserves HTTP %i and Retry-After, hides secret echoes and never retries",
  async (status) => {
    const up = vi.fn<typeof fetch>(
      async () =>
        new Response(JSON.stringify({ error: { message: env.LOVABLE_API_KEY } }), {
          status,
          headers: {
            "content-type": "application/problem+json",
            "retry-after": "11",
            "x-request-id": "safe-id",
            "set-cookie": "s=private",
            authorization: "private",
          },
        }),
    );
    const r = await serveGateway(
      post("/v1/responses", '{"model":"vendor/chat","input":"hi"}'),
      deps(up),
    );
    expect(r.status).toBe(status);
    expect(r.headers.get("retry-after")).toBe("11");
    expect(r.headers.get("x-request-id")).toBe("safe-id");
    expect(r.headers.has("set-cookie")).toBe(false);
    expect(r.headers.has("authorization")).toBe(false);
    expect(await r.text()).not.toContain(env.LOVABLE_API_KEY);
    expect(up).toHaveBeenCalledOnce();
  },
);

it.each([
  [200, "text/html", 502],
  [403, "text/html", 403],
  [307, "text/plain", 502],
] as const)(
  "keeps an upstream HTML page or unexpected redirect (%i) out of API clients",
  async (status, type, expected) => {
    const up = vi.fn<typeof fetch>(
      async () =>
        new Response("<html>internal</html>", {
          status,
          headers: { "content-type": type, location: "https://elsewhere.example" },
        }),
    );
    const r = await serveGateway(post("/v1/responses", '{"model":"vendor/chat"}'), deps(up));
    expect(r.status).toBe(expected);
    expect(r.headers.get("location")).toBeNull();
    expect(r.headers.get("content-type")).toContain("application/json");
    expect(await r.text()).not.toContain("<html>");
  },
);

it("lets a browser SDK preflight its diagnostic header names without forwarding their values upstream", async () => {
  const names = "authorization, content-type, x-stainless-lang, anthropic-version";
  const r = await serveGateway(
    new Request("https://gateway.example/v1/messages", {
      method: "OPTIONS",
      headers: { "access-control-request-headers": names },
    }),
  );
  expect(r.status).toBe(204);
  expect(r.headers.get("access-control-allow-headers")).toBe(names);
});
