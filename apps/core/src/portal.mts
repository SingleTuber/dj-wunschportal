import { DatabaseSync } from "node:sqlite";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createMusicRequestStore } from "./music-requests.mjs";
import { createEventStore } from "./events.mjs";
import { HttpError, readForm, reply, songFields } from "../../shared/portal-http.mjs";

export function openPortal() {
  const path = process.env.MWP_DB_PATH || join(homedir(), ".dj-wunschportal", "portal.sqlite");
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout = 3000");
  const store = createMusicRequestStore(db);
  const events = createEventStore(db, process.env.MWP_EVENT_ID?.trim() || undefined);
  const listeners = new Set<ServerResponse>();
  const guestListeners = new Set<ServerResponse>();

  function submissionState() {
    const event = events.current();
    return JSON.stringify({ eventId: event?.id ?? "", paused: event ? store.isPaused(event.id) : false });
  }
  function notify(intakeChanged = false) {
    for (const listener of listeners) listener.write("data: changed\n\n");
    if (intakeChanged) {
      const message = "data: " + submissionState() + "\n\n";
      for (const listener of guestListeners) listener.write(message);
    }
  }
  function stale() {
    return new HttpError(412, "Diese Veranstaltung ist nicht mehr aktiv.");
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
        return reply(res, 200, submissionState(), "application/json");
      }
      if (req.method === "POST" && req.url === "/event/start") {
        const form = await readForm(req);
        const name = form.get("name")?.trim();
        if (!name || name.length > 100 || form.getAll("name").length !== 1 || /[\x00-\x1f\x7f]/.test(name)) {
          throw new HttpError(400, "Gib einen Veranstaltungsnamen mit 1 bis 100 Zeichen ein.");
        }
        if (!events.start(name)) throw new HttpError(409, "Es läuft bereits eine Veranstaltung.");
        notify(true);
        res.writeHead(201).end();
        return;
      }
      if (req.method === "POST" && req.url === "/event/end") {
        const form = await readForm(req);
        if (form.get("confirm") !== "yes") throw new HttpError(400, "Bestätigung erforderlich.");
        if (!events.end(form.get("eventId") ?? "")) throw stale();
        notify(true);
        res.writeHead(204).end();
        return;
      }
      if (req.method === "POST" && (req.url === "/submissions/pause" || req.url === "/submissions/resume")) {
        const paused = req.url === "/submissions/pause";
        const id = (await readForm(req)).get("eventId") ?? "";
        const changed = events.withActive(id, () => store.setPaused(id, paused));
        if (changed === undefined) throw stale();
        if (changed) notify(true);
        res.writeHead(204).end();
        return;
      }
      if (req.method === "POST" && (req.url === "/requests" || req.url === "/tables/1/requests")) {
        const form = await readForm(req);
        const fields = songFields(form);
        const eventId = form.get("eventId") ?? "";
        const result = events.withActive(eventId, () => store.add({ ...fields, eventId }));
        if (result === undefined) throw stale();
        if (result === null) throw new HttpError(409, "Die Wunschannahme ist pausiert.");
        if (result === "open") throw new HttpError(422, "Dieser Song steht schon auf der Wunschliste.");
        if (result === "played") throw new HttpError(422, "Der DJ hat diesen Song bei dieser Veranstaltung schon gespielt.");
        notify();
        return reply(res, 201, JSON.stringify({ id: result }), "application/json");
      }
      if (req.method === "GET" && req.url === "/requests") {
        const event = events.current();
        const list = event && {
          event, paused: store.isPaused(event.id),
          open: store.listForEvent(event.id, false), played: store.listForEvent(event.id, true)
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
        const eventId = (await readForm(req)).get("eventId") ?? "";
        const result = events.withActive(eventId, () => Number.isSafeInteger(id) && store.markPlayed(eventId, id));
        if (result === undefined) throw stale();
        if (!result) throw new HttpError(404, "Dieser Wunsch gehört nicht zur aktiven Veranstaltung.");
        notify();
        res.writeHead(204).end();
        return;
      }
      reply(res, 404, "Nicht gefunden.");
    }
  };
}
