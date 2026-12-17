import type { DatabaseSync } from 'node:sqlite'

interface NewMusicRequest {
  eventId: string
  tableId: string
  title: string
  artist: string
}

function required(value: string, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(field + ' fehlt')
  }
  return value.trim()
}

export function createMusicRequestStore(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS music_requests (
      id INTEGER PRIMARY KEY,
      event_id TEXT NOT NULL,
      table_id TEXT NOT NULL,
      title TEXT NOT NULL,
      artist TEXT NOT NULL
    )
  `)

  // Keep the original request records intact, including databases from the first CORE-01 build.
  db.exec(`
    CREATE TABLE IF NOT EXISTS played_music_requests (
      request_id INTEGER PRIMARY KEY REFERENCES music_requests(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS paused_submissions (
      event_id TEXT PRIMARY KEY NOT NULL
    )
  `)
  const paused = db.prepare('SELECT 1 FROM paused_submissions WHERE event_id = ?')
  const pause = db.prepare('INSERT OR IGNORE INTO paused_submissions (event_id) VALUES (?)')
  const resume = db.prepare('DELETE FROM paused_submissions WHERE event_id = ?')
  const mark = db.prepare(`
    INSERT OR IGNORE INTO played_music_requests (request_id)
    SELECT id FROM music_requests WHERE event_id = ? AND id = ?
  `)
  const exists = db.prepare('SELECT 1 FROM music_requests WHERE event_id = ? AND id = ?')
  const insert = db.prepare(`
    INSERT INTO music_requests (event_id, table_id, title, artist)
    SELECT ?, ?, ?, ?
    WHERE NOT EXISTS (SELECT 1 FROM paused_submissions WHERE event_id = ?)
  `)
  const list = db.prepare(`
    SELECT id, event_id AS eventId, table_id AS tableId, title, artist
    FROM music_requests LEFT JOIN played_music_requests ON request_id = id
    WHERE event_id = ? AND (? IS NULL OR (request_id IS NOT NULL) = ?)
    ORDER BY id
  `)

  return {
    isPaused(eventId: string) {
      return paused.get(eventId) !== undefined
    },
    setPaused(eventId: string, value: boolean) {
      const statement = value ? pause : resume
      return statement.run(eventId).changes !== 0
    },
    add(request: NewMusicRequest) {
      const eventId = required(request.eventId, 'Veranstaltung')
      // Check and insert in one statement, even for forms opened before the pause.
      const row = insert.run(
        eventId,
        required(request.tableId, 'Tisch'),
        required(request.title, 'Titel'),
        required(request.artist, 'Interpret'),
        eventId
      )
      return row.changes === 0 ? null : Number(row.lastInsertRowid)
    },
    markPlayed(eventId: string, id: number) {
      if (mark.run(eventId, id).changes) return true
      return exists.get(eventId, id) !== undefined
    },
    listForEvent(eventId: string, played?: boolean) {
      const filter = played === undefined ? null : Number(played)
      return list.all(eventId, filter, filter).map(row => ({ ...row }))
    }
  }
}
