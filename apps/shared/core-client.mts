import { request, type IncomingMessage, type ServerResponse } from "node:http";
import { HttpError } from "./portal-http.mjs";
import { coreRouteAllowed, type Scope } from "./core-policy.mjs";
import type { WebConfig } from "./runtime-config.mjs";

export function createCoreClient(config: WebConfig) {
  const scope: Scope = config.mode === "local" ? "local" : config.service === "gateway" ? "guest" : "admin";
  function endpoint(path: string, method: string, guestHash?: string) {
    if (!coreRouteAllowed(scope, method, path) || (scope === "admin" && guestHash !== undefined)) {
      throw new HttpError(403, "IPC-Zugriff nicht freigegeben.");
    }
    if (!config.endpoint) throw new HttpError(503, "Der Core ist gerade nicht erreichbar.");
    return config.endpoint;
  }
  async function callCore(path: string, method = "GET", form?: URLSearchParams, guestHash?: string, deadline = 6000) {
    const socketPath = endpoint(path, method, guestHash);
    const body = form?.toString();
    try {
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        const req = request({ socketPath, path, method, agent: false, signal: AbortSignal.timeout(deadline),
          headers: {
            ...(body === undefined ? {} : { "content-type": "application/x-www-form-urlencoded" }),
            ...(guestHash ? { "x-guest-hash": guestHash } : {})
          }
        }, resolve);
        req.on("error", reject);
        req.end(body);
      });
      // Bound the IPC response without altering the usual local regression behavior.
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of response) {
        size += chunk.length;
        if (size > 8 * 1024 * 1024) {
          response.destroy();
          throw new HttpError(503, "Der Core ist gerade nicht erreichbar.");
        }
        chunks.push(chunk);
      }
      const text = Buffer.concat(chunks).toString("utf8");
      if ((response.statusCode ?? 500) >= 400) {
        throw new HttpError(response.statusCode ?? 500, text);
      }
      return text;
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(503, "Der Core ist gerade nicht erreichbar.");
    }
  }

  function relayEvents(res: ServerResponse, path: "/events" | "/submissions/events" = "/events", guestHash?: string) {
    const socketPath = endpoint(path, "GET", guestHash);
    let stream: IncomingMessage | undefined;
    const req = request({ socketPath, path, agent: false,
      headers: guestHash ? { "x-guest-hash": guestHash } : {}
    }, response => {
      clearTimeout(connectTimeout);
      stream = response;
      if (res.destroyed || res.writableEnded) { response.destroy(); return; }
      if (response.statusCode !== 200 || response.headers["content-type"] !== "text/event-stream") {
        response.destroy();
        if (!res.headersSent) res.writeHead(503);
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      response.on("error", () => res.end());
      response.pipe(res);
    });
    const connectTimeout = setTimeout(() => req.destroy(new Error("IPC connect timeout")), 6000);
    connectTimeout.unref();
    res.once("close", () => { clearTimeout(connectTimeout); stream?.destroy(); req.destroy(); });
    req.once("error", () => {
      clearTimeout(connectTimeout);
      if (!res.headersSent && !res.destroyed) res.writeHead(503);
      res.end();
    });
    req.end();
  }
  async function ready(): Promise<boolean> {
    try {
      const parsed = JSON.parse(await callCore("/health/ready", "GET", undefined, undefined, 1200));
      return parsed?.ready === true && parsed?.status === "ok";
    } catch { return false; }
  }
  return { callCore, relayEvents, ready };
}
