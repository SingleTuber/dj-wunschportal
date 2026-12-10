import { env } from "node:process";
import { startHealthServer } from "../../shared/health-server.mjs";

startHealthServer("gateway", env.MWP_GATEWAY_PORT ?? "3100");
