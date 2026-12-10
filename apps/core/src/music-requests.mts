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

  const insert = db.prepare(`
    INSERT INTO music_requests (event_id, table_id, title, artist)
    VALUES (?, ?, ?, ?)
  `)
  const list = db.prepare(`
    SELECT id, event_id AS eventId, table_id AS tableId, title, artist
    FROM music_requests WHERE event_id = ? ORDER BY id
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
    listForEvent(eventId: string) {
      return list.all(eventId).map(row => ({ ...row }))
    }
  }
}
