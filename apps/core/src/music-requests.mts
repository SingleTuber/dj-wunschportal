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
    )
  `)
  const mark = db.prepare(`
    INSERT OR IGNORE INTO played_music_requests (request_id)
    SELECT id FROM music_requests WHERE event_id = ? AND id = ?
  `)
  const exists = db.prepare('SELECT 1 FROM music_requests WHERE event_id = ? AND id = ?')
  const insert = db.prepare(`
    INSERT INTO music_requests (event_id, table_id, title, artist)
    VALUES (?, ?, ?, ?)
  `)
  const list = db.prepare(`
    SELECT id, event_id AS eventId, table_id AS tableId, title, artist
    FROM music_requests LEFT JOIN played_music_requests ON request_id = id
    WHERE event_id = ? AND (? IS NULL OR (request_id IS NOT NULL) = ?)
    ORDER BY id
  `)

  return {
    add(request: NewMusicRequest) {
      const row = insert.run(
        required(request.eventId, 'Veranstaltung'),
        required(request.tableId, 'Tisch'),
        required(request.title, 'Titel'),
        required(request.artist, 'Interpret')
      )
      return Number(row.lastInsertRowid)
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
