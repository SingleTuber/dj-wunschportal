import { env } from "node:process";
import { startHealthServer } from "../../shared/health-server.mjs";

startHealthServer("admin", env.MWP_ADMIN_PORT ?? "3101");
