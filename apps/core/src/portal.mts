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
import { HttpError, MutationNotApplied, readForm, reply, songFields } from "../../shared/portal-http.mjs";

const applicationId = 0x4d575031;
const schemaVersion = 1;
function initialize(db: DatabaseSync) {
  return transaction(db, () => ({
    store: createMusicRequestStore(db),
    events: createEventStore(db, process.env.MWP_EVENT_ID?.trim() || undefined)
  }));
}
function schema(db: DatabaseSync) {
  return JSON.stringify(db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_schema ORDER BY type,name").all());
}
function openKnownProduction(db: DatabaseSync) {
  const marker = db.prepare("PRAGMA application_id").get()?.application_id;
  const version = db.prepare("PRAGMA user_version").get()?.user_version;
  if (marker === 0 && version === 0 && schema(db) === "[]") {
    return transaction(db, () => {
      const result = initialize(db);
      db.exec("PRAGMA application_id = " + applicationId + "; PRAGMA user_version = " + schemaVersion);
      return result;
    });
  }
  // Reject unknown versions and extra/missing schema objects before running any migration.
  if (marker !== applicationId || version !== schemaVersion) throw new Error("Unbekannte Produktionsdatenbank");
  const expected = new DatabaseSync(":memory:");
  try {
    initialize(expected);
    if (schema(db) !== schema(expected)) throw new Error("Unerwartetes Produktionsschema");
  } finally { expected.close(); }
  if (db.prepare("PRAGMA quick_check").get()?.quick_check !== "ok"
      || db.prepare("PRAGMA foreign_key_check").get()
      || db.prepare(`SELECT event_id FROM music_requests UNION SELECT event_id FROM paused_submissions
        UNION SELECT event_id FROM submission_limits EXCEPT SELECT id FROM active_event`).get())
    throw new Error("Inkonsistenter Produktionsbestand");
  return initialize(db);
}

export function openPortal(productionPath?: string) {
  const path = productionPath ?? (process.env.MWP_DB_PATH || join(homedir(), ".dj-wunschportal", "portal.sqlite"));
  if (!productionPath && path !== ":memory:") mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path, {allowExtension:false});
  let initialized: ReturnType<typeof initialize>;
  try {
    db.exec("PRAGMA trusted_schema = OFF; PRAGMA busy_timeout = 100");
    if (productionPath) {
      // No legacy imports in production. Verify and initialize within the same write lock.
      initialized = transaction(db, () => openKnownProduction(db));
    } else initialized = initialize(db);
  } catch (error) { db.close(); throw error; }
  if (productionPath) db.enableDefensive(true);
  const {store,events} = initialized;
  let ending = false, closed = false, databaseFailure = false;
  function lockDatabase() {
    if (databaseFailure) return;
    databaseFailure = true;
    // End every existing stream, including idle tabs. No more healthy heartbeats.
    clearInterval(heartbeat);
    for (const writer of listeners.values()) writer.destroy();
    for (const {writer} of guestListeners.values()) writer.destroy();
    listeners.clear();
    guestListeners.clear();
  }
  function recordDatabaseError(error: unknown) {
    if (error instanceof HttpError || !error || typeof error !== "object") return;
    const sqlite = error as { code?: string; errcode?: number };
    // SQLite extended result codes carry the primary result in the low byte.
    if (typeof sqlite.errcode === "number") {
      const primary = sqlite.errcode & 255;
      if (primary !== 5 && primary !== 6 && [8, 10, 11, 13, 14, 15, 26].includes(primary)) lockDatabase();
    } else if (sqlite.code?.startsWith("ERR_SQLITE")) {
      lockDatabase();
    }
  }
  function isOperational() { return !ending && !closed && !databaseFailure; }
  function requireOperational() { if (!isOperational()) throw new MutationNotApplied(); }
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
    if (!isOperational()) return;
    for(const writer of listeners.values())writer.write(": heartbeat\n\n");
    for(const {writer} of guestListeners.values())writer.write(": heartbeat\n\n");
  },ssePolicy.heartbeat);
  heartbeat.unref();

  function submissionState(owner?: Owner) {
    const event = events.current();
    const guestHash = owner && (owner.eventId === undefined || owner.eventId === event?.id) ? owner.hash : undefined;
    const own=guestHash&&event?store.guestPage(event.id,guestHash):undefined;
    return JSON.stringify({
      eventId: event?.id ?? "", paused: event ? store.isPaused(event.id) : false,
      restriction: guestHash && event ? store.restriction(event.id, guestHash) : undefined,
      wishes: own?.wishes,
      ...(own?.next?{wishTotal:own.total,wishBefore:own.next,wishOpenTotal:own.openTotal}:{})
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
      requireOperational();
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
        requireOperational();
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
        requireOperational();
        if (form.get("confirm") !== "yes") throw new HttpError(400, "Bestätigung erforderlich.");
        if (!events.end(form.get("eventId") ?? "")) throw stale();
        notify(true);
        res.writeHead(204).end();
        return;
      }
      if (req.method === "POST" && req.url === "/submissions/limits") {
        const form = await readForm(req);
        requireOperational();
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
        requireOperational();
        const changed = events.withActive(id, () => store.setPaused(id, paused));
        if (changed === undefined) throw stale();
        if (changed) notify(true);
        res.writeHead(204).end();
        return;
      }
      if (req.method === "POST" && (req.url === "/requests" || req.url === "/tables/1/requests")) {
        const form = await readForm(req);
        requireOperational();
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
      const guestHistory=/^\/submissions\/history\/([a-f0-9-]{36})\/(?:(open)\/)?(0|[1-9]\d{0,15})$/.exec(req.url??"");
      if(req.method==="GET"&&guestHistory){
        const event=events.current(),cursor=Number(guestHistory[3]),openOnly=guestHistory[2]==="open";
        if(!guestHash||!event||event.id!==guestHistory[1]||owner?.eventId!==event.id||!Number.isSafeInteger(cursor)||(!openOnly&&cursor===0)) throw stale();
        const part=store.guestPage(event.id,guestHash,cursor,openOnly);
        return reply(res,200,JSON.stringify({eventId:event.id,wishes:part.wishes,wishTotal:part.total,wishBefore:part.next,wishOpenTotal:part.openTotal}),"application/json");
      }
      const djHistory=/^\/requests\/page\/([a-f0-9-]{36})\/(open|played|rejected)\/([1-9]\d{0,15})$/.exec(req.url??"");
      if(req.method==="GET"&&djHistory){
        const event=events.current(),cursor=Number(djHistory[3]);
        if(!event||event.id!==djHistory[1]||!Number.isSafeInteger(cursor))throw stale();
        return reply(res,200,JSON.stringify({event,...store.djPage(event.id,djHistory[2] as "open"|"played"|"rejected",cursor)}),"application/json");
      }
      if (req.method === "GET" && req.url === "/requests") {
        const event = events.current();
        const list = event && {
          event, paused: store.isPaused(event.id),
          limits: store.limits(event.id), ...store.djOverview(event.id)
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
        requireOperational();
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
