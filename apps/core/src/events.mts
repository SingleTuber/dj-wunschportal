import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export function transaction<T>(db: DatabaseSync, run: () => T): T {
  if (db.isTransaction) return run();
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = run();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export function createEventStore(db: DatabaseSync, previousName = "Lokale Veranstaltung") {
  transaction(db, () => {
    // The presence of the table marks the one-time upgrade, even after an event ends.
    if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='active_event'").get()) return;
    db.exec(`
      CREATE TABLE active_event (
        slot INTEGER PRIMARY KEY CHECK (slot = 1),
        id TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL
      )
    `);
    const legacy = db.prepare(`
      SELECT event_id FROM music_requests UNION SELECT event_id FROM paused_submissions
    `).all().map(row => String(row.event_id));
    const name = legacy.includes(previousName) ? previousName : legacy.length === 1 ? legacy[0] : null;
    if (name) {
      const id = randomUUID();
      db.prepare("INSERT INTO active_event VALUES (1, ?, ?)").run(id, name);
      db.prepare("UPDATE music_requests SET event_id = ? WHERE event_id = ?").run(id, name);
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
      return insert.run(randomUUID(), name).changes === 1;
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
