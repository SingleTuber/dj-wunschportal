import { startHealthServer } from "../../shared/health-server.mjs";
import { createCoreClient } from "../../shared/core-client.mjs";
import { loadWebConfig } from "../../shared/runtime-config.mjs";
import { createAdminPortal } from "./portal-route.mjs";

const config = loadWebConfig("admin");
const core = createCoreClient(config);
// Production still uses the existing unconditional fail-closed gate in webHandler.
// The isolated authenticated route is not attached until all F09/F10/F11 checks are ready.
await startHealthServer(config, createAdminPortal(core), core.ready);
