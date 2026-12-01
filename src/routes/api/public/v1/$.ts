import { createFileRoute } from "@tanstack/react-router";

const dispatch = async ({ request }: { request: Request }) =>
  (await import("@/server")).serveGateway(request);

export const Route = createFileRoute("/api/public/v1/$")({
  server: { handlers: { GET: dispatch, POST: dispatch, OPTIONS: dispatch } },
});
