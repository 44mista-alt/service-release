import { createHash } from "node:crypto";
import { vi } from "vitest";

export const fixtureKey = "gateway-unit-test-fixture";

vi.doMock("../lib/gateway-key.server", () => ({
  gatewayKeySha256: createHash("sha256").update(fixtureKey).digest("hex"),
}));
