import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { HttpError } from "./portal-http.mjs";
import { decodeProof, normalizeIP, type ProductionWebConfig } from "./runtime-config.mjs";

export function headerValues(rawHeaders: readonly string[], name: string): string[] {
  const values: string[] = [];
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    if (rawHeaders[i].toLowerCase() === name) values.push(rawHeaders[i + 1]);
  }
  return values;
}
function denied(): never {
  throw new HttpError(403, "Diese Anfrage ist nicht freigegeben.");
}
export function checkProductionRequest(req: IncomingMessage, config: ProductionWebConfig): string {
  const remote = req.socket.remoteAddress && normalizeIP(req.socket.remoteAddress);
  if (!remote || !config.proxyPeers.includes(remote)) denied();
  const proof = headerValues(req.rawHeaders, "x-mwp-proxy-proof");
  const supplied = proof.length === 1 ? decodeProof(proof[0]) : undefined;
  if (!supplied || !timingSafeEqual(supplied, config.proxyProof)) denied();
  const host = headerValues(req.rawHeaders, "host");
  if (host.length !== 1 || host[0] !== config.authority) denied();
  // Caddy must replace this field with the direct client peer. It is not an identity credential.
  const clients = headerValues(req.rawHeaders, "x-mwp-client-ip");
  const client = clients.length === 1 && normalizeIP(clients[0]);
  if (!client || headerValues(req.rawHeaders, "x-guest-hash").length || headerValues(req.rawHeaders, "x-guest-event-id").length) denied();
  const origins = headerValues(req.rawHeaders, "origin");
  if (origins.length > 1 || (origins.length === 1 && origins[0] !== config.origin) ||
      (req.method === "POST" && origins.length !== 1)) denied();
  if (req.method !== "GET" && req.method !== "POST") throw new HttpError(405, "Methode nicht freigegeben.");
  // The actual router checks the exact raw path; forbid target forms that could be normalized differently.
  if (!req.url || !/^\/[A-Za-z0-9/_.-]*$/.test(req.url) || req.url.includes("//") ||
      req.url.split("/").some(part => part === "." || part === "..")) {
    throw new HttpError(404, "Nicht gefunden.");
  }
  return client;
}
