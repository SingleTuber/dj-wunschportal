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
  const guestListeners = new Set<ServerResponse>();
  function submissionState() {
    return store.isPaused(event) ? "paused" : "open";
  }
  function notify() {
    for (const listener of listeners) listener.write("data: changed\n\n");
  }

  return {
    close() {
      for (const listener of listeners) listener.end();
      listeners.clear();
      for (const listener of guestListeners) listener.end();
      guestListeners.clear();
      db.close();
    },
    async route(req: IncomingMessage, res: ServerResponse) {
      if (req.method === "GET" && req.url === "/submissions") {
        return reply(res, 200, submissionState());
      }
      if (req.method === "POST" && (req.url === "/submissions/pause" || req.url === "/submissions/resume")) {
        const paused = req.url === "/submissions/pause";
        if (store.setPaused(event, paused)) {
          notify();
          const message = "data: " + submissionState() + "\n\n";
          for (const listener of guestListeners) listener.write(message);
        }
        res.writeHead(204).end();
        return;
      }
      if (req.method === "POST" && req.url === "/tables/1/requests") {
        const fields = songFields(await readForm(req));
        const result = store.add({ ...fields, eventId: event, tableId: "tisch-1" });
        if (result === null) throw new HttpError(409, "Die Wunschannahme ist pausiert.");
        if (result === "open") throw new HttpError(422, "Dieser Song steht schon auf der Wunschliste.");
        if (result === "played") throw new HttpError(422, "Der DJ hat diesen Song bei dieser Veranstaltung schon gespielt.");
        notify();
        return reply(res, 201, JSON.stringify({ id: result }), "application/json");
      }
      if (req.method === "GET" && req.url === "/requests") {
        const list = {
          event, paused: store.isPaused(event),
          open: store.listForEvent(event, false), played: store.listForEvent(event, true)
        };
        return reply(res, 200, JSON.stringify(list), "application/json");
      }
      if (req.method === "GET" && (req.url === "/events" || req.url === "/submissions/events")) {
        const guest = req.url === "/submissions/events";
        const subscribers = guest ? guestListeners : listeners;
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
        res.write("data: " + (guest ? submissionState() : "ready") + "\n\n");
        subscribers.add(res);
        res.once("close", () => subscribers.delete(res));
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
