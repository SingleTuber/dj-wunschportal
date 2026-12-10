import { DatabaseSync } from "node:sqlite";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createMusicRequestStore } from "./music-requests.mjs";
import { HttpError, readForm, reply, songFields } from "../../shared/portal-http.mjs";

export function openPortal() {
  const path = process.env.MWP_DB_PATH || join(homedir(), ".dj-wunschportal", "portal.sqlite");
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  const event = process.env.MWP_EVENT_ID?.trim() || "Lokale Veranstaltung";
  const store = createMusicRequestStore(db);
  const listeners = new Set<ServerResponse>();
  function notify() {
    for (const listener of listeners) listener.write("data: changed\n\n");
  }

  return {
    close() {
      for (const listener of listeners) listener.end();
      listeners.clear();
      db.close();
    },
    async route(req: IncomingMessage, res: ServerResponse) {
      if (req.method === "POST" && req.url === "/tables/1/requests") {
        const fields = songFields(await readForm(req));
        const id = store.add({ ...fields, eventId: event, tableId: "tisch-1" });
        notify();
        return reply(res, 201, JSON.stringify({ id }), "application/json");
      }
      if (req.method === "GET" && req.url === "/requests") {
        const list = { event, open: store.listForEvent(event, false), played: store.listForEvent(event, true) };
        return reply(res, 200, JSON.stringify(list), "application/json");
      }
      if (req.method === "GET" && req.url === "/events") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
        res.write("data: ready\n\n");
        listeners.add(res);
        res.once("close", () => listeners.delete(res));
        return;
      }
      const match = /^\/requests\/([1-9]\d*)\/played$/.exec(req.url ?? "");
      if (req.method === "POST" && match) {
        const id = Number(match[1]);
        if (!Number.isSafeInteger(id) || !store.markPlayed(event, id)) {
          throw new HttpError(404, "Dieser Wunsch gehört nicht zur aktiven Veranstaltung.");
        }
        notify();
        res.writeHead(204).end();
        return;
      }
      reply(res, 404, "Nicht gefunden.");
    }
  };
}
