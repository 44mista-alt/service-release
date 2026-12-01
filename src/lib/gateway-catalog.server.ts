import { listModels } from "@lovable.dev/ai-gateway";

export const UPSTREAM_ORIGIN = "https://ai.gateway.lovable.dev";
export const CATALOG_TTL_MS = 5 * 60_000;
const FAILURE_BACKOFF_MS = 3_000;

export const POST_SURFACES = new Map([
  ["chat/completions", "chat-completions"],
  ["responses", "responses"],
  ["messages", "messages"],
  ["interactions", "interactions"],
  ["embeddings", "embeddings"],
  ["images/generations", "image-generation"],
  ["images/edits", "image-edit"],
  ["audio/speech", "speech"],
  ["audio/transcriptions", "transcription"],
  ["music", "music"],
  ["videos", "videos"],
  ["systemone", "systemone"],
]);

interface CatalogModel {
  id: string;
  object: "model";
  supported_surfaces: string[];
  [key: string]: unknown;
}

export interface CachedCatalog {
  payload: {
    object: "list";
    workspace_models: "included";
    inference_region?: string;
    data: CatalogModel[];
  };
  byId: Map<string, CatalogModel>;
  supportedSurfaces: Set<string>;
  expiresAt: number;
}

export type CatalogLoader = (apiKey: string) => Promise<unknown>;
type CacheSlot = {
  key: string;
  value?: CachedCatalog;
  pending?: Promise<CachedCatalog>;
  retryAt: number;
};
let active: CacheSlot | undefined;

export function resetCatalogCache(): void {
  active = undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseCatalog(raw: unknown, expiresAt: number): CachedCatalog {
  if (
    !isRecord(raw) ||
    raw["object"] !== "list" ||
    raw["workspace_models"] !== "included" ||
    !Array.isArray(raw["data"])
  ) {
    throw new Error("Workspace model catalog unavailable");
  }

  const byId = new Map<string, CatalogModel>();
  const supportedSurfaces = new Set<string>();
  for (const item of raw["data"]) {
    if (!isRecord(item)) throw new Error("Invalid catalog entry");
    const id = item["id"];
    const surfaces = item["supported_surfaces"];
    if (
      typeof id !== "string" ||
      !id.trim() ||
      !Array.isArray(surfaces) ||
      !surfaces.every((s): s is string => typeof s === "string")
    ) {
      throw new Error("Invalid catalog entry");
    }
    const model: CatalogModel = { ...item, id, object: "model", supported_surfaces: surfaces };
    byId.set(id, model);
    for (const surface of surfaces) supportedSurfaces.add(surface);
  }
  return {
    payload: {
      object: "list",
      workspace_models: "included",
      data: [...byId.values()],
      ...(typeof raw["inference_region"] === "string"
        ? { inference_region: raw["inference_region"] }
        : {}),
    },
    byId,
    supportedSurfaces,
    expiresAt,
  };
}

const loadWorkspaceCatalog: CatalogLoader = (apiKey) => {
  // listModels allows an environment override. Discovery and inference must use the same official origin.
  const override = process.env["LOVABLE_AI_GATEWAY_URL"]?.trim().replace(/\/+$/, "");
  if (override && override !== UPSTREAM_ORIGIN) throw new Error("Unexpected catalog origin");
  return listModels({ apiKey, maxRetries: 0, signal: AbortSignal.timeout(10_000) });
};

export async function getModelCatalog(
  apiKey: string,
  load = loadWorkspaceCatalog,
  now = Date.now,
): Promise<CachedCatalog> {
  if (active?.key !== apiKey) active = { key: apiKey, retryAt: 0 };
  const slot = active;
  if (slot.value && now() < slot.value.expiresAt) return slot.value;
  if (now() < slot.retryAt) throw new Error("Catalog refresh is backing off");
  if (!slot.pending) {
    slot.pending = Promise.resolve()
      .then(() => load(apiKey))
      .then((raw) => (slot.value = parseCatalog(raw, now() + CATALOG_TTL_MS)))
      .catch((error: unknown) => {
        slot.retryAt = now() + FAILURE_BACKOFF_MS;
        throw error;
      })
      .finally(() => {
        delete slot.pending;
      });
  }
  return slot.pending;
}

export function supportedEndpoints(surfaces: readonly string[]): string[] {
  const endpoints = Array.from(POST_SURFACES)
    .filter(([, surface]) => surfaces.includes(surface))
    .map(([path]) => "POST /v1/" + path);
  if (surfaces.includes("videos")) {
    endpoints.push("GET /v1/videos/{id}", "GET /v1/videos/{id}/content");
  }
  return endpoints;
}
