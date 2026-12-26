import type { IncomingMessage, ServerResponse } from "node:http";

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string, readonly retryAfter?: number) {
    super(message);
    this.status = status;
  }
}

// Only the Core can certify that a mutation did not start. All other
// transport/5xx failures of a submitted mutation must be treated as uncertain.
export class MutationNotApplied extends HttpError {
  constructor() { super(503, "Vorübergehend nicht verfügbar. Die Änderung wurde nicht begonnen.", 1); }
}
export class MutationOutcomeUnknown extends HttpError {
  constructor() { super(503, "Wir konnten die Annahme der Änderung nicht bestätigen. Prüfe zuerst den aktuellen Stand. Nicht automatisch erneut senden."); }
}

export async function readForm(req: IncomingMessage, strict = false): Promise<URLSearchParams> {
  const type = req.headers["content-type"]?.split(";")[0]?.trim();
  if (type !== "application/x-www-form-urlencoded") {
    throw new HttpError(415, "Bitte verwende das Formular.");
  }
  if (strict) {
    // Reject ambiguous Content-Type and encodings on protected authentication/mutation paths.
    const types = req.rawHeaders.filter((_, i) => i % 2 === 0 && req.rawHeaders[i].toLowerCase() === "content-type");
    if (types.length !== 1 || !/^application\/x-www-form-urlencoded(?:;\s*charset=utf-8)?$/i.test(req.headers["content-type"] ?? "")) {
      throw new HttpError(415, "Bitte verwende das Formular.");
    }
  }
  if (strict && req.headers["content-length"] !== undefined && Number(req.headers["content-length"]) > 8192) {
    throw new HttpError(413, "Die Eingabe ist zu lang.");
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
  const bytes = Buffer.concat(chunks);
  if (!strict) return new URLSearchParams(bytes.toString("utf8"));
  try {
    const raw = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    // URLSearchParams alone silently replaces invalid percent escapes/UTF-8; reject these
    // before comparing exact credentials or forwarding any protected form field.
    for (const field of raw.split("&")) decodeURIComponent(field.replaceAll("+", " "));
    return new URLSearchParams(raw);
  } catch {
    throw new HttpError(400, "Ungültige Formulardaten.");
  }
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
  if (error instanceof HttpError && error.status === 413) res.setHeader("Connection","close");
  if (error instanceof HttpError && error.status === 429 && error.retryAfter !== undefined) {
    res.setHeader("Retry-After", String(error.retryAfter));
    // Do not allow an unconsumed request body to retain an overloaded keep-alive connection.
    res.setHeader("Connection", "close");
  }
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
