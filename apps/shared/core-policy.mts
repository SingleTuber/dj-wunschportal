import { HttpError } from "./portal-http.mjs";
import { headerValues } from "./request-guard.mjs";
import type { IncomingMessage } from "node:http";

export type Scope = "local" | "guest" | "admin";
const health = new Set(["/health/live", "/health/ready"]);
const guestGet = new Set(["/submissions", "/submissions/events"]);
const adminGet = new Set(["/requests", "/events"]);
const adminPost = new Set(["/event/start", "/event/end", "/submissions/limits", "/submissions/pause", "/submissions/resume"]);

export function coreRouteAllowed(scope: Scope, method: string | undefined, path: string | undefined): boolean {
  if (scope === "local") return true; // Local-only compatibility; production creates no local listener.
  if (!path) return false;
  if (method === "GET") return health.has(path) || (scope === "guest" ? guestGet.has(path) : adminGet.has(path));
  if (method !== "POST") return false;
  if (scope === "guest") return path === "/requests";
  if (adminPost.has(path)) return true;
  const status = /^\/requests\/([1-9]\d*)\/(reserved|played|rejected)$/.exec(path);
  return !!status && Number.isSafeInteger(Number(status[1]));
}
export function enforceCorePolicy(scope: Scope, req: IncomingMessage) {
  if (!coreRouteAllowed(scope, req.method, req.url)) throw new HttpError(403, "IPC-Zugriff nicht freigegeben.");
  if (scope === "local") return;
  const hashes = headerValues(req.rawHeaders, "x-guest-hash");
  if ((scope === "admin" && hashes.length) || hashes.length > 1 ||
      (hashes.length === 1 && !/^[a-f0-9]{64}$/.test(hashes[0]))) {
    throw new HttpError(400, "Ungültige IPC-Anfrage.");
  }
}
