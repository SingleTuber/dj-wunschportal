import { request, type IncomingMessage, type ServerResponse } from "node:http";
import { SseWriter } from "./sse-writer.mjs";
import { HttpError, MutationNotApplied, MutationOutcomeUnknown } from "./portal-http.mjs";
import { coreRouteAllowed, type Scope } from "./core-policy.mjs";
import { isGuestOwner, type GuestOwner } from "./guest-identity.mjs";
import type { WebConfig } from "./runtime-config.mjs";

function retryAfter(value: unknown): number | undefined {
  return typeof value==="string"&&/^[1-9]\d{0,3}$/.test(value)?Number(value):undefined;
}

export function createCoreClient(config: WebConfig) {
  const scope: Scope = config.mode === "local" ? "local" : config.service === "gateway" ? "guest" : "admin";
  function endpoint(path: string, method: string, owner?: GuestOwner) {
    if (!coreRouteAllowed(scope, method, path) || (scope === "admin" && owner !== undefined)) {
      throw new HttpError(403, "IPC-Zugriff nicht freigegeben.");
    }
    if (owner !== undefined && !isGuestOwner(owner)) throw new HttpError(400, "Ungültige IPC-Anfrage.");
    if (scope === "guest" && ((method === "POST" && !owner) || (path.startsWith("/health/") && owner))) {
      throw new HttpError(400, "Ungültige IPC-Anfrage.");
    }
    if (!config.endpoint) throw new HttpError(503, "Der Core ist gerade nicht erreichbar.");
    return config.endpoint;
  }
  async function callCore(path: string, method = "GET", form?: URLSearchParams, owner?: GuestOwner, deadline = 6000) {
    const socketPath = endpoint(path, method, owner);
    const body = form?.toString();
    try {
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        const req = request({ socketPath, path, method, agent: false, signal: AbortSignal.timeout(deadline),
          headers: {
            ...(body === undefined ? {} : { "content-type": "application/x-www-form-urlencoded" }),
            ...(owner ? { "x-guest-hash": owner.hash, "x-guest-event-id": owner.eventId } : {})
          }
        }, resolve);
        req.on("error", reject);
        req.end(body);
      });
      // Bound the IPC response without altering the usual local regression behavior.
      const chunks: Buffer[] = [];
      const limit=scope==="guest"?128*1024:scope==="admin"?2*1024*1024:8*1024*1024;
      let size = 0;
      for await (const chunk of response) {
        size += chunk.length;
        if (size > limit) {
          response.destroy();
          throw method === "POST" ? new MutationOutcomeUnknown() : new HttpError(503, "Der Core ist gerade nicht erreichbar.");
        }
        chunks.push(chunk);
      }
      const text = Buffer.concat(chunks).toString("utf8");
      if ((response.statusCode ?? 500) >= 400) {
        if (method === "POST" && (response.statusCode ?? 500) >= 500) {
          if (response.statusCode === 503 && response.headers["x-mwp-mutation-outcome"] === "not-started") throw new MutationNotApplied();
          throw new MutationOutcomeUnknown();
        }
        throw new HttpError(response.statusCode ?? 500, text, retryAfter(response.headers["retry-after"]));
      }
      if (method === "POST") {
        const expected = path === "/requests" || path === "/tables/1/requests" || path === "/event/start" ? 201 : 204;
        if(response.statusCode !== expected) throw new MutationOutcomeUnknown();
        if(path === "/requests" || path === "/tables/1/requests") {
          try { const result=JSON.parse(text); if (!Number.isSafeInteger(result.id) || result.id<=0) throw Error(); }
          catch { throw new MutationOutcomeUnknown(); }
        }
      }
      return text;
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw method === "POST" ? new MutationOutcomeUnknown() : new HttpError(503, "Der Core ist gerade nicht erreichbar.");
    }
  }

  function relayEvents(res: ServerResponse, path: "/events" | "/submissions/events" = "/events", owner?: GuestOwner) {
    const socketPath = endpoint(path, "GET", owner);
    let stream: IncomingMessage | undefined;
    const req = request({ socketPath, path, agent: false,
      headers: owner ? { "x-guest-hash": owner.hash, "x-guest-event-id": owner.eventId } : {}
    }, response => {
      clearTimeout(connectTimeout);
      stream = response;
      if (res.destroyed || res.writableEnded) { response.destroy(); return; }
      if (response.statusCode !== 200 || response.headers["content-type"] !== "text/event-stream") {
        response.destroy();
        if (!res.headersSent) {
          const overloaded=response.statusCode===429;
          if(overloaded)res.setHeader("Retry-After",String(retryAfter(response.headers["retry-after"])??1));
          res.writeHead(overloaded?429:503,{"cache-control":"no-store"});
        }
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      const writer=new SseWriter(res);
      const resume=()=>{if(!response.destroyed)response.resume();};
      response.on("data",(chunk:Buffer)=>{
        if(!writer.write(chunk)){response.pause();if(!res.destroyed)res.once("drain",resume);}
      });
      response.once("end",()=>writer.end());
      response.once("error",()=>writer.destroy());
      response.once("aborted",()=>writer.destroy());
      res.once("close",()=>res.removeListener("drain",resume));
    });
    const connectTimeout = setTimeout(() => req.destroy(new Error("IPC connect timeout")), 6000);
    connectTimeout.unref();
    res.once("close", () => { clearTimeout(connectTimeout); stream?.destroy(); req.destroy(); });
    req.once("error", () => {
      clearTimeout(connectTimeout);
      if(res.destroyed||res.writableEnded)return;
      if (!res.headersSent) res.writeHead(503);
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
