import { TransportBudget } from "./transport-budget.mjs";
import { TrafficBudget, trafficPolicies } from "./traffic-budget.mjs";
import { fail, checkLocalRequest, reply, HttpError } from "./portal-http.mjs";
import { checkProductionRequest } from "./request-guard.mjs";
import { createServer, type IncomingMessage, type ServerResponse, type Server } from "node:http";
import { stdout } from "node:process";
import { isIP } from "node:net";
import type { WebConfig } from "./runtime-config.mjs";

type PortalRoute = (req: IncomingMessage, res: ServerResponse) => Promise<void>;
type ReadyProbe = () => Promise<boolean>;
function sendHealth(res: ServerResponse, service: string, ready?: boolean) {
  const value = ready === undefined ? { service, status: "ok" } :
    { service, status: ready ? "ok" : "unavailable", ready };
  res.writeHead(ready === false ? 503 : 200, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(value));
}
function listen(server: Server, port: number, host: string, ipv6Only = false) {
  return new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen({ port, host, ipv6Only }, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
}
function createHttp(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  return createServer({ headersTimeout: 10000, requestTimeout: 15000,
    maxHeaderSize: 16384, keepAliveTimeout: 5000, connectionsCheckingInterval: 1000 }, handler);
}
export function webHandler(config: WebConfig, route: PortalRoute, ready: ReadyProbe, started: () => boolean) {
  return async (req: IncomingMessage, res: ServerResponse) => {
    if (config.mode === "local") {
      if (req.method === "GET" && req.url === "/health") return sendHealth(res, config.service);
      if (req.method === "GET" && req.url === "/health/ready") return sendHealth(res, config.service, await ready());
      checkLocalRequest(req);
    } else {
      checkProductionRequest(req, config);
      // Health is only on a separate loopback listener in production (not an exception to the web guard).
      if (req.url === "/health" || req.url?.startsWith("/health/") || req.url === "/ready" || req.url?.startsWith("/ready/")) {
        throw new HttpError(404, "Nicht gefunden.");
      }
      if (!started()) throw new HttpError(503, "Der Dienst ist noch nicht bereit.");
      // DEPLOY-01.02 safety gate: no production portal exposure before F09/F10/F11.
      // Covers BOTH services regardless of route, config or valid proof. Removed only with tested
      // authentication/cookies/limits in the next approved implementation phase.
      throw new HttpError(503, "Der Produktionsbetrieb ist noch nicht freigegeben.");
    }
    return route(req, res);
  };
}

export async function startHealthServer(config: WebConfig, route: PortalRoute, readyProbe: ReadyProbe, onClose: () => void = () => {}) {
  let started = false, stopping = false;
  const servers: Server[] = [];
  const ready = async () => {
    // All production web services are intentionally non-ready until DEPLOY-01.03.
    // Probe the scoped core dependency, then apply the explicit release gate.
    if (!started || stopping) return false;
    const coreReady = await readyProbe().catch(() => false);
    return config.mode === "local" && coreReady;
  };
  const handler = webHandler(config, route, ready, () => started && !stopping);
  const close = () => {
    if (stopping) return;
    stopping = true;
    started = false;
    try { onClose(); } catch { process.exitCode = 1; }
    for (const server of servers) { server.close(); server.closeAllConnections(); }
  };
  const fatal = () => { process.exitCode = 1; console.error("Webdienst konnte nicht gestartet oder betrieben werden."); close(); };
  process.once("SIGTERM", close);
  process.once("SIGINT", close);
  try {
    if (config.mode === "production") {
      const healthBudget=new TrafficBudget(trafficPolicies.health);
      const webTransport=new TransportBudget(config.service==="gateway"?560:64);
      const health = createHttp((req, res) => {
        void healthBudget.run(res,{stream:false,post:false},async()=>{
        if (req.method === "GET" && req.url === "/health/live") return sendHealth(res, config.service);
        if (req.method === "GET" && req.url === "/health/ready") {
          return sendHealth(res,config.service,await ready());
        }
        reply(res, 404, "Nicht gefunden.");
        }).catch(e=>fail(res,e));
      });
      new TransportBudget(12).attach(health);
      servers.push(health);
      await listen(health, config.healthPort, "127.0.0.1");
      health.on("error", fatal);
      for (const address of config.bindAddresses) {
        if (stopping) throw new Error("stopping");
        const server = createHttp((req, res) => { void handler(req, res).catch(e => fail(res, e)); });
        webTransport.attach(server);
        servers.push(server);
        await listen(server, config.port, address, isIP(address) === 6);
        server.on("error", fatal);
      }
      if (stopping) throw new Error("stopping");
      started = true;
      stdout.write(JSON.stringify({ service: config.service, mode: config.mode, status: "gated" }) + "\n");
    } else {
      const server = createHttp((req, res) => { void handler(req, res).catch(e => fail(res, e)); });
      servers.push(server);
      await listen(server, config.port, "127.0.0.1");
      server.on("error", fatal);
      if (stopping) throw new Error("stopping");
      started = true;
      const address = server.address();
      if (address && typeof address !== "string") {
        stdout.write(JSON.stringify({ service: config.service, address: address.address, port: address.port }) + "\n");
      }
    }
  } catch { fatal(); }
}
