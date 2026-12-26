import { randomUUID } from "node:crypto";
import { MutationNotApplied } from "../../shared/portal-http.mjs";
import type { DatabaseSync } from "node:sqlite";

export function transaction<T>(db: DatabaseSync, run: () => T): T {
  if (db.isTransaction) return run();
  try { db.exec("BEGIN IMMEDIATE"); }
  catch (error) {
    // At this exact stage the transaction has not started.
    const code = (error as {errcode?:number})?.errcode;
    if (typeof code === "number" && [5, 6].includes(code & 255) && !db.isTransaction) throw new MutationNotApplied();
    throw error;
  }
  try {
    const result = run();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export function createEventStore(db: DatabaseSync, previousName?: string) {
  transaction(db, () => {
    const migrated = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='active_event'").get();
    const ids = db.prepare(`
      SELECT event_id FROM music_requests UNION SELECT event_id FROM paused_submissions
      UNION SELECT event_id FROM submission_limits
    `).all().map(row => String(row.event_id));
    // A marker with no active row also represents a deliberately ended event.
    // Never re-import left-over data, even if a different name is supplied later.
    if (migrated) {
      const current = db.prepare("SELECT id FROM active_event WHERE slot = 1").get();
      if (ids.some(id => id !== current?.id)) {
        console.warn("Nicht zugeordnete Veranstaltungsdaten vorhanden. Bestand separat prüfen.");
      }
      return;
    }
    const name = ids.length > 1 ? previousName : ids[0];
    if (ids.length && (!name?.trim() || !ids.includes(name))) {
      throw new Error("Altbestand nicht eindeutig. Vor dem ersten Start MWP_EVENT_ID auf den gewünschten alten Veranstaltungsnamen setzen.");
    }
    if (ids.length > 1) {
      console.warn("Nur die gewählte Veranstaltung wird übernommen. Übrige Altdaten bleiben separat erhalten.");
    }
    db.exec(`
      CREATE TABLE active_event (
        slot INTEGER PRIMARY KEY CHECK (slot = 1),
        id TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL
      )
    `);
    if (name) {
      const id = randomUUID();
      db.prepare("INSERT INTO active_event VALUES (1, ?, ?)").run(id, name);
      db.prepare("UPDATE music_requests SET event_id = ? WHERE event_id = ?").run(id, name);
      db.prepare("UPDATE submission_limits SET event_id = ? WHERE event_id = ?").run(id, name);
      db.prepare("UPDATE paused_submissions SET event_id = ? WHERE event_id = ?").run(id, name);
    }
  });

  const read = db.prepare("SELECT id, name FROM active_event WHERE slot = 1");
  const insert = db.prepare("INSERT INTO active_event VALUES (1, ?, ?) ON CONFLICT(slot) DO NOTHING");
  const clearPlayed = db.prepare(`
    DELETE FROM played_music_requests WHERE request_id IN
      (SELECT id FROM music_requests WHERE event_id = ?)
  `);
  const clearRequests = db.prepare("DELETE FROM music_requests WHERE event_id = ?");
  const clearLimits = db.prepare("DELETE FROM submission_limits WHERE event_id = ?");
  const clearPause = db.prepare("DELETE FROM paused_submissions WHERE event_id = ?");
  const clearEvent = db.prepare("DELETE FROM active_event WHERE id = ?");

  function current() {
    const row = read.get();
    return row ? { id: String(row.id), name: String(row.name) } : null;
  }

  return {
    current,
    start(name: string) {
      return transaction(db, () => insert.run(randomUUID(), name).changes === 1);
    },
    withActive<T>(id: string, operation: () => T): T | undefined {
      return transaction(db, () => current()?.id === id ? operation() : undefined);
    },
    end(id: string) {
      return transaction(db, () => {
        if (current()?.id !== id) return false;
        clearPlayed.run(id);
        clearRequests.run(id);
        clearPause.run(id);
        clearLimits.run(id);
        clearEvent.run(id);
        return true;
      });
    }
  };
}
