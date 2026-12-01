import { createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/")({
  server: {
    handlers: { GET: async ({ request }) => (await import("@/server")).serveGateway(request) },
  },
});
