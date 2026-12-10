import type { IncomingMessage, ServerResponse } from "node:http";

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function readForm(req: IncomingMessage): Promise<URLSearchParams> {
  const type = req.headers["content-type"]?.split(";")[0]?.trim();
  if (type !== "application/x-www-form-urlencoded") {
    throw new HttpError(415, "Bitte verwende das Formular.");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 8192) {
      req.resume();
      throw new HttpError(413, "Die Eingabe ist zu lang.");
    }
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}

export function songFields(form: URLSearchParams) {
  function field(key: string, label: string) {
    const values = form.getAll(key);
    const value = values[0]?.trim();
    if (values.length !== 1 || !value || value.length > 200) {
      throw new HttpError(400, label + " muss zwischen 1 und 200 Zeichen enthalten.");
    }
    return value;
  }
  return { title: field("title", "Titel"), artist: field("artist", "Interpret") };
}

export function reply(res: ServerResponse, status: number, body: string, type = "text/plain") {
  res.writeHead(status, { "content-type": type + "; charset=utf-8", "cache-control": "no-store",
    "x-content-type-options": "nosniff", "referrer-policy": "same-origin",
    "content-security-policy": "default-src 'none'; script-src 'self'; connect-src 'self'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'" });
  res.end(body);
}

export function fail(res: ServerResponse, error: unknown) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) { res.end(); return; }
  reply(res, error instanceof HttpError ? error.status : 500,
    error instanceof HttpError ? error.message : "Die Anfrage konnte nicht verarbeitet werden.");
}

export function checkLocalRequest(req: IncomingMessage) {
  const host = "127.0.0.1:" + req.socket.localPort;
  if (req.headers.host !== host) {
    throw new HttpError(403, "Diese Adresse ist für das Portal nicht freigegeben. Öffne den Link aus dem Startfenster mit 127.0.0.1.");
  }
  if (req.method === "POST" && req.headers.origin !== "http://" + host) {
    throw new HttpError(403, "Die Herkunft des Formulars konnte nicht bestätigt werden. Öffne den Link aus dem Startfenster in einem neuen Tab und sende das Formular dort ab.");
  }
}

export function redirect(res: ServerResponse, location: string) {
  res.writeHead(303, { location, "cache-control": "no-store" });
  res.end();
}
