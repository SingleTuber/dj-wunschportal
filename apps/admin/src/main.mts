import { startHealthServer } from "../../shared/health-server.mjs";
import { createCoreClient } from "../../shared/core-client.mjs";
import { loadWebConfig } from "../../shared/runtime-config.mjs";
import { createAdminPortal } from "./portal-route.mjs";
import { createAdminSecurity } from "./auth-service.mjs";

const config = loadWebConfig("admin");
const core = createCoreClient(config);
// Production still uses the existing unconditional fail-closed gate in webHandler.
// The prepared, fail-closed auth route is now wired, but request dispatch is still blocked.
const security = createAdminSecurity(config, createAdminPortal(core));
await startHealthServer(config, security.route, core.ready, security.close);
