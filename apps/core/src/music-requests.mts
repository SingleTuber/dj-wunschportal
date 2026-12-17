import type { DatabaseSync } from 'node:sqlite'
import { transaction } from './events.mjs'

interface NewMusicRequest {
  eventId: string
  title: string
  artist: string
  guestHash?: string
}

function required(value: string, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new TypeError(field + ' fehlt')
  }
  return value.trim()
}

function songKey(value: string) {
  return value.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase()
}

export function createMusicRequestStore(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS music_requests (
      id INTEGER PRIMARY KEY,
      event_id TEXT NOT NULL,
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
    );
    CREATE INDEX IF NOT EXISTS music_requests_by_event ON music_requests(event_id)
  `)
  transaction(db, () => {
    const columns = db.prepare('PRAGMA table_info(music_requests)').all()
    if (!columns.some(column => column.name === 'status')) {
      // Import CORE-05 exactly once. Existing songs have no known guest.
      db.exec(`
        ALTER TABLE music_requests ADD COLUMN status TEXT NOT NULL DEFAULT 'received'
          CHECK (status IN ('received', 'reserved', 'played', 'rejected'));
        UPDATE music_requests SET status = 'played'
          WHERE id IN (SELECT request_id FROM played_music_requests)
      `)
    }
    if (!columns.some(column => column.name === 'guest_hash')) {
      db.exec('ALTER TABLE music_requests ADD COLUMN guest_hash TEXT')
    }
    db.exec('CREATE INDEX IF NOT EXISTS requests_by_guest ON music_requests(event_id, guest_hash)')
  })
  db.function('song_key', { deterministic: true }, value => songKey(String(value)))
  // Use the original fields so requests saved before this check also count.
  const duplicate = db.prepare(`
    SELECT MAX(status = 'played') AS played
    FROM music_requests
    WHERE event_id = ? AND song_key(title) = ? AND song_key(artist) = ?
  `)
  const paused = db.prepare('SELECT 1 FROM paused_submissions WHERE event_id = ?')
  const pause = db.prepare('INSERT OR IGNORE INTO paused_submissions (event_id) VALUES (?)')
  const resume = db.prepare('DELETE FROM paused_submissions WHERE event_id = ?')
  const find = db.prepare('SELECT status, guest_hash FROM music_requests WHERE event_id = ? AND id = ?')
  const update = db.prepare('UPDATE music_requests SET status = ? WHERE event_id = ? AND id = ?')
  function changeStatus(eventId: string, id: number, status: 'reserved' | 'played' | 'rejected') {
    return transaction(db, () => {
      const row = find.get(eventId, id)
      if (!row) return null
      const changed = row.status !== status
      if (changed && (row.status === 'played' || row.status === 'rejected')) return 'conflict' as const
      if (changed) update.run(status, eventId, id)
      return { changed, guestHash: typeof row.guest_hash === 'string' ? row.guest_hash : undefined }
    })
  }
  // Older databases require a value in table_id. Leave it empty for shared requests.
  const legacy = db.prepare("PRAGMA table_info(music_requests)").all().some(column => column.name === 'table_id')
  const insert = db.prepare(legacy
    ? "INSERT INTO music_requests (event_id, table_id, title, artist, guest_hash) VALUES (?, '', ?, ?, ?)"
    : "INSERT INTO music_requests (event_id, title, artist, guest_hash) VALUES (?, ?, ?, ?)")
  const list = db.prepare(`
    SELECT id, event_id AS eventId, title, artist
    FROM music_requests
    WHERE event_id = ? AND (? IS NULL OR (status <> 'rejected' AND (status = 'played') = ?))
    ORDER BY id
  `)

  const personal = db.prepare(`
    SELECT title, artist, status FROM music_requests
    WHERE event_id = ? AND guest_hash = ? ORDER BY id DESC
  `)
  const dj = db.prepare('SELECT id, title, artist, status FROM music_requests WHERE event_id = ? ORDER BY id')

  return {
    changeStatus,
    forGuest(eventId: string, guestHash: string) {
      return personal.all(eventId, guestHash)
    },
    forDj(eventId: string) {
      const rows = dj.all(eventId)
      return {
        open: rows.filter(row => row.status === 'received' || row.status === 'reserved'),
        played: rows.filter(row => row.status === 'played'),
        rejected: rows.filter(row => row.status === 'rejected')
      }
    },
    isPaused(eventId: string) {
      return paused.get(eventId) !== undefined
    },
    setPaused(eventId: string, value: boolean) {
      const statement = value ? pause : resume
      return statement.run(eventId).changes !== 0
    },
    add(request: NewMusicRequest) {
      const eventId = required(request.eventId, 'Veranstaltung')
      const title = required(request.title, 'Titel')
      const artist = required(request.artist, 'Interpret')
      // Serialize the pause check, duplicate check and write across connections.
      return transaction(db, () => {
        if (paused.get(eventId)) return null
        const played = duplicate.get(eventId, songKey(title), songKey(artist))?.played
        if (played === null) return Number(insert.run(eventId, title, artist, request.guestHash ?? null).lastInsertRowid)
        return played === 1 ? 'played' : 'open'
      })
    },
    markPlayed(eventId: string, id: number) {
      const result = changeStatus(eventId, id, 'played')
      return result !== null && result !== 'conflict'
    },
    listForEvent(eventId: string, played?: boolean) {
      const filter = played === undefined ? null : Number(played)
      return list.all(eventId, filter, filter).map(row => ({ ...row }))
    }
  }
}
