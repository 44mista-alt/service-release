import { describe, expect, it } from "vitest";
import worker from "../server";

describe("Fetch entry", () => {
  const request = (path: string, method = "GET") =>
    new Request("https://gateway.example" + path, { method });

  it("exposes health as JSON and serves JSON for unknown URLs", async () => {
    const health = await worker.fetch(request("/"));
    expect(await health.json()).toEqual({ status: "ok" });
    expect(health.headers.get("access-control-expose-headers")).toBeNull();
    expect(health.headers.get("access-control-allow-headers")).toBeNull();
    const missing = await worker.fetch(request("/unknown"));
    expect(missing.status).toBe(404);
    expect(missing.headers.get("content-type")).toMatch(/application\/json/);
  });

  it.each(["/v1", "/api/public/v1"])(
    "protects %s and allows a credential-free preflight",
    async (base) => {
      const env = {};
      const denied = await worker.fetch(request(base + "/models"), env);
      expect(denied.status).toBe(401);
      const options = await worker.fetch(request(base + "/messages", "OPTIONS"), env);
      expect(options.status).toBe(204);
      expect(options.headers.get("access-control-allow-headers")).toMatch(/X-Api-Key/i);
    },
  );
});
