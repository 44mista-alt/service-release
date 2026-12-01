import { createRootRoute, Outlet } from "@tanstack/react-router";

// Required by the Lovable build preset. HTTP requests are served by the Fetch entry in src/server.ts.
export const Route = createRootRoute({ component: Outlet });
