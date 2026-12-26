import { HttpError } from "./portal-http.mjs";
import { headerValues } from "./request-guard.mjs";
import { isEventId, isGuestHash } from "./guest-identity.mjs";
import type { IncomingMessage } from "node:http";

export type Scope = "local" | "guest" | "admin";
const health = new Set(["/health/live", "/health/ready"]);
const guestGet = new Set(["/submissions", "/submissions/events"]);
const adminGet = new Set(["/requests", "/events"]);
const adminPost = new Set(["/event/start", "/event/end", "/submissions/limits", "/submissions/pause", "/submissions/resume"]);

export function coreRouteAllowed(scope: Scope, method: string | undefined, path: string | undefined): boolean {
  if (scope === "local") return true; // Local-only compatibility; production creates no local listener.
  if (!path) return false;
  if (method === "GET") {
    const match=(scope==="guest"?/^\/submissions\/history\/([a-f0-9-]{36})\/(?:open\/)?(0|[1-9]\d{0,15})$/:/^\/requests\/page\/([a-f0-9-]{36})\/(?:open|played|rejected)\/([1-9]\d{0,15})$/).exec(path);
    return health.has(path)||(scope==="guest"?guestGet.has(path):adminGet.has(path))||
      (!!match&&isEventId(match[1])&&Number.isSafeInteger(Number(match[2]))&&(match[2]!=="0"||path.includes("/open/")));
  }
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
  const events = headerValues(req.rawHeaders, "x-guest-event-id");
  const identityForbidden = scope === "admin" || health.has(req.url ?? "");
  if ((identityForbidden && (hashes.length || events.length)) ||
      hashes.length !== events.length || hashes.length > 1 ||
      (hashes.length === 1 && (!isGuestHash(hashes[0]) || !isEventId(events[0]))) ||
      (scope === "guest" && req.method === "POST" && hashes.length !== 1)) {
    throw new HttpError(400, "Ungültige IPC-Anfrage.");
  }
}
