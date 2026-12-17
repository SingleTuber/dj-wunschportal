import { request, type ServerResponse } from "node:http";
import { HttpError } from "./portal-http.mjs";

function endpoint() {
  const socketPath = process.env.MWP_CORE_ENDPOINT;
  if (!socketPath) throw new HttpError(503, "Der Core ist nicht verbunden. Starte das lokale Portal.");
  return socketPath;
}

export async function callCore(path: string, method = "GET", form?: URLSearchParams, guestHash?: string) {
  const socketPath = endpoint();
  const body = form?.toString();
  try {
    const response = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
      const req = request({ socketPath, path, method, agent: false, signal: AbortSignal.timeout(6000),
        headers: {
          ...(body === undefined ? {} : { "content-type": "application/x-www-form-urlencoded" }),
          ...(guestHash ? { "x-guest-hash": guestHash } : {})
        }
      }, resolve);
      req.on("error", reject);
      req.end(body);
    });
    response.setEncoding("utf8");
    let text = "";
    for await (const chunk of response) text += chunk;
    if ((response.statusCode ?? 500) >= 400) {
      throw new HttpError(response.statusCode ?? 500, text);
    }
    return text;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(503, "Der Core ist gerade nicht erreichbar.");
  }
}

export function relayEvents(res: ServerResponse, path: "/events" | "/submissions/events" = "/events", guestHash?: string) {
  const req = request({ socketPath: endpoint(), path, agent: false,
    headers: guestHash ? { "x-guest-hash": guestHash } : {}
  }, stream => {
    if (stream.statusCode !== 200) { stream.resume(); res.writeHead(503).end(); return; }
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    stream.on("error", () => res.end());
    stream.pipe(res);
  });
  res.once("close", () => req.destroy());
  req.once("error", () => {
    if (!res.headersSent && !res.destroyed) res.writeHead(503);
    res.end();
  });
  req.end();
}
