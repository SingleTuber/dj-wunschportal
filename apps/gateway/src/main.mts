import { startHealthServer } from "../../shared/health-server.mjs";
import { createCoreClient } from "../../shared/core-client.mjs";
import { loadWebConfig } from "../../shared/runtime-config.mjs";
import { createGatewayPortal } from "./portal-route.mjs";

const config = loadWebConfig("gateway");
const core = createCoreClient(config);
// The production listener still has the unconditional release gate in webHandler.
await startHealthServer(config, createGatewayPortal(config, core), core.ready);
