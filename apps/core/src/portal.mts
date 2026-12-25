import { SseWriter, ssePolicy } from "../../shared/sse-writer.mjs";
import { isEventId, isGuestHash } from "../../shared/guest-identity.mjs";
import { DatabaseSync } from "node:sqlite";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createMusicRequestStore } from "./music-requests.mjs";
import { createEventStore, transaction } from "./events.mjs";
import { parseLimits } from "../../shared/limits.mjs";
import { HttpError, readForm, reply, songFields } from "../../shared/portal-http.mjs";

function initialize(db: DatabaseSync) {
  try {
    // Roll back schema upgrades too if the legacy event cannot be selected.
    return transaction(db, () => ({
      store: createMusicRequestStore(db),
      events: createEventStore(db, process.env.MWP_EVENT_ID?.trim() || undefined)
    }));
  } catch (error) {
    db.close();
    throw error;
  }
}

export function openPortal(productionPath?: string) {
  const path = productionPath ?? (process.env.MWP_DB_PATH || join(homedir(), ".dj-wunschportal", "portal.sqlite"));
  if (!productionPath && path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout = 3000");
  const { store, events } = initialize(db);
  if (productionPath) {
    try { db.exec("BEGIN IMMEDIATE"); db.exec("ROLLBACK"); }
    catch (error) { db.close(); throw error; }
  }
  let ending = false, closed = false, databaseFailure = false;
  function recordDatabaseError(error: unknown) {
    if (error instanceof HttpError || !error || typeof error !== "object") return;
    const sqlite = error as { code?: string; errcode?: number };
    // SQLite extended result codes carry the primary result in the low byte.
    if (typeof sqlite.errcode === "number") {
      const primary = sqlite.errcode & 255;
      if (primary !== 5 && primary !== 6 && [8, 10, 11, 13, 14, 15, 26].includes(primary)) databaseFailure = true;
    } else if (sqlite.code?.startsWith("ERR_SQLITE")) {
      databaseFailure = true;
    }
  }
  function isOperational() { return !ending && !closed && !databaseFailure; }
  function isReady() {
    if (!isOperational()) return false;
    try {
      // Read the actual schema and prepare statements that reflect every active-event table.
      db.prepare("SELECT slot, id, name FROM active_event LIMIT 1").get();
      db.prepare("SELECT id, event_id, title, artist, status FROM music_requests LIMIT 1").get();
      db.prepare("SELECT request_id FROM played_music_requests LIMIT 1").get();
      db.prepare("SELECT event_id FROM paused_submissions LIMIT 1").get();
      db.prepare("SELECT event_id FROM submission_limits LIMIT 1").get();
      return true;
    } catch (error) { recordDatabaseError(error); return false; }
  }
  const listeners = new Map<ServerResponse, SseWriter>();
  type Owner = { hash: string; eventId?: string };
  const guestListeners = new Map<ServerResponse, {owner:Owner|undefined;writer:SseWriter}>();
  const heartbeat=setInterval(()=>{
    for(const writer of listeners.values())writer.write(": heartbeat\n\n");
    for(const {writer} of guestListeners.values())writer.write(": heartbeat\n\n");
  },ssePolicy.heartbeat);
  heartbeat.unref();

  function submissionState(owner?: Owner) {
    const event = events.current();
    const guestHash = owner && (owner.eventId === undefined || owner.eventId === event?.id) ? owner.hash : undefined;
    return JSON.stringify({
      eventId: event?.id ?? "", paused: event ? store.isPaused(event.id) : false,
      restriction: guestHash && event ? store.restriction(event.id, guestHash) : undefined,
      wishes: guestHash && event ? store.forGuest(event.id, guestHash) : undefined
    });
  }
  function notify(intakeChanged = false, guestHash?: string) {
    for (const writer of listeners.values()) writer.write("data: changed\n\n");
    for (const {writer,owner} of guestListeners.values()) {
      if (intakeChanged || (guestHash && guestHash === owner?.hash)) {
        writer.write("data: " + submissionState(owner) + "\n\n");
      }
    }
  }
  function stale() {
    return new HttpError(412, "Diese Veranstaltung ist nicht mehr aktiv.");
  }

  function stopStreams() {
    ending = true;
    clearInterval(heartbeat);
    for (const writer of listeners.values()) writer.end();
    listeners.clear();
    for (const {writer} of guestListeners.values()) writer.end();
    guestListeners.clear();
  }
  return {
    isReady,
    isOperational,
    recordDatabaseError,
    stopStreams,
    close() {
      if (closed) return;
      stopStreams();
      closed = true;
      db.close();
    },
    async route(req: IncomingMessage, res: ServerResponse) {
      const hash = req.headers["x-guest-hash"];
      const guestHash = isGuestHash(hash) ? hash : undefined;
      const guestEvent = req.headers["x-guest-event-id"];
      // The production IPC policy requires a validated pair. Hash-only requests are legacy local-only.
      if (guestEvent !== undefined && (!isEventId(guestEvent) || !guestHash)) throw new HttpError(400, "Ungültige Gastkennung.");
      const owner: Owner | undefined = guestHash ? { hash:guestHash, eventId:guestEvent } : undefined;
      if (req.method === "GET" && req.url === "/submissions") {
        return reply(res, 200, submissionState(owner), "application/json");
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
      if (req.method === "POST" && req.url === "/submissions/limits") {
        const form = await readForm(req);
        const limits = parseLimits(form);
        if (!limits || form.getAll("eventId").length !== 1) {
          throw new HttpError(400, "Bitte prüfe die Eingaben für die Wunschlimits.");
        }
        const id = form.get("eventId")!;
        const saved = events.withActive(id, () => {
          const expected = parseLimits(form, "expected");
          if (!expected) throw new HttpError(400, "Öffne die Wunschlimits erneut und prüfe die Eingaben.");
          const current = store.limits(id);
          if (current.maxOpen !== expected.maxOpen || current.cooldownSeconds !== expected.cooldownSeconds) {
            throw new HttpError(409, "Die Wunschlimits wurden inzwischen geändert.");
          }
          store.setLimits(id, limits);
          return true;
        });
        if (!saved) throw stale();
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
        if (!guestHash) throw new HttpError(400, "Die Gastkennung fehlt.");
        if (guestEvent !== undefined && (form.getAll("eventId").length !== 1 || guestEvent !== eventId)) throw stale();
        const result = events.withActive(eventId, () => store.add({ ...fields, eventId, guestHash }));
        if (result === undefined) throw stale();
        if (result === null) throw new HttpError(409, "Die Wunschannahme ist pausiert.");
        if (result === "open") throw new HttpError(422, "Dieser Song wurde für diese Veranstaltung schon eingereicht.");
        if (result === "played") throw new HttpError(422, "Der DJ hat diesen Song bei dieser Veranstaltung schon gespielt.");
        if (typeof result === "object") throw new HttpError(429, "Dein Wunsch wurde noch nicht gesendet.");
        notify(false, guestHash);
        return reply(res, 201, JSON.stringify({ id: result }), "application/json");
      }
      if (req.method === "GET" && req.url === "/requests") {
        const event = events.current();
        const list = event && {
          event, paused: store.isPaused(event.id),
          limits: store.limits(event.id), ...store.forDj(event.id)
        };
        return reply(res, 200, JSON.stringify(list), "application/json");
      }
      if (req.method === "GET" && (req.url === "/events" || req.url === "/submissions/events")) {
        if (ending) throw new HttpError(503, "Der Core wird beendet.");
        const guest = req.url === "/submissions/events";
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
        const writer=new SseWriter(res);
        if (guest) guestListeners.set(res, {owner,writer});
        else listeners.set(res,writer);
        const remove=()=>{guest?guestListeners.delete(res):listeners.delete(res);res.removeListener("close",remove);res.removeListener("finish",remove);};
        res.once("close",remove);res.once("finish",remove);
        writer.write("data: " + (guest ? submissionState(owner) : "ready") + "\n\n");
        return;
      }
      const match = /^\/requests\/([1-9]\d*)\/(reserved|played|rejected)$/.exec(req.url ?? "");
      if (req.method === "POST" && match) {
        const id = Number(match[1]);
        const eventId = (await readForm(req)).get("eventId") ?? "";
        const status = match[2] as "reserved" | "played" | "rejected";
        const result = events.withActive(eventId, () => Number.isSafeInteger(id) && store.changeStatus(eventId, id, status));
        if (result === undefined) throw stale();
        if (!result) throw new HttpError(404, "Dieser Wunsch gehört nicht zur aktiven Veranstaltung.");
        if (result === "conflict") throw new HttpError(409, "Dieser Wunsch wurde bereits gespielt oder abgelehnt.");
        if (result.changed) notify(false, result.guestHash);
        res.writeHead(204).end();
        return;
      }
      reply(res, 404, "Nicht gefunden.");
    }
  };
}
