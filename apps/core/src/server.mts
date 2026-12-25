import type { IncomingMessage, ServerResponse } from "node:http";
import { fail, reply } from "../../shared/portal-http.mjs";
import { enforceCorePolicy, type Scope } from "../../shared/core-policy.mjs";
import { getHealth } from "./health.mjs";

type Portal = {
  isReady(): boolean;
  isOperational(): boolean;
  recordDatabaseError(error: unknown): void;
  route(req: IncomingMessage, res: ServerResponse): Promise<void>;
};
export function coreHandler(portal: Portal, scope: Scope, available: () => boolean) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    try {
      enforceCorePolicy(scope, req);
      if (req.method === "GET" && (req.url === "/health/live" || (scope === "local" && req.url === "/health"))) {
        return reply(res, 200, JSON.stringify(getHealth()), "application/json");
      }
      if (req.method === "GET" && req.url === "/health/ready") {
        const ready = available() && portal.isReady();
        return reply(res, ready ? 200 : 503, JSON.stringify({ service: "core", status: ready ? "ok" : "unavailable", ready }), "application/json");
      }
      if (!available() || (scope !== "local" && !portal.isOperational())) return reply(res, 503, "Der Core ist gerade nicht bereit.");
      await portal.route(req, res);
    } catch (error) {
      portal.recordDatabaseError(error);
      fail(res, error);
    }
  };
}
