import type { DatabaseSync } from 'node:sqlite'
import { bounds, defaults, type Limits, type Restriction } from '../../shared/limits.mjs'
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

export function createMusicRequestStore(db: DatabaseSync, now: () => number = Date.now) {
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
    if (!columns.some(column => column.name === 'submitted_ms')) {
      // Older requests count towards the cap, but have no known submission time.
      db.exec('ALTER TABLE music_requests ADD COLUMN submitted_ms INTEGER')
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS submission_limits (
        event_id TEXT PRIMARY KEY NOT NULL,
        max_open INTEGER NOT NULL CHECK (max_open BETWEEN ${bounds.maxOpen.min} AND ${bounds.maxOpen.max}),
        cooldown_seconds INTEGER NOT NULL CHECK (cooldown_seconds BETWEEN ${bounds.cooldownSeconds.min} AND ${bounds.cooldownSeconds.max})
      ) STRICT
    `)
    db.exec('CREATE INDEX IF NOT EXISTS requests_by_guest ON music_requests(event_id, guest_hash)')
  })
  db.function('song_key', { deterministic: true }, value => songKey(String(value)))
  // Use the original fields so requests saved before this check also count.
  const duplicate = db.prepare(`
    SELECT MAX(status = 'played') AS played
    FROM music_requests
    WHERE event_id = ? AND song_key(title) = ? AND song_key(artist) = ?
  `)
  const readLimits = db.prepare('SELECT max_open, cooldown_seconds FROM submission_limits WHERE event_id = ?')
  const saveLimits = db.prepare(`
    INSERT INTO submission_limits (event_id, max_open, cooldown_seconds) VALUES (?, ?, ?)
    ON CONFLICT(event_id) DO UPDATE SET max_open = excluded.max_open, cooldown_seconds = excluded.cooldown_seconds
  `)
  const usage = db.prepare(`
    SELECT COUNT(*) FILTER (WHERE status IN ('received', 'reserved')) AS active,
           MAX(submitted_ms) AS latest
    FROM music_requests WHERE event_id = ? AND guest_hash = ?
  `)

  function limits(eventId: string): Limits {
    const row = readLimits.get(eventId)
    return row ? { maxOpen: Number(row.max_open), cooldownSeconds: Number(row.cooldown_seconds) } : { ...defaults }
  }

  function restriction(eventId: string, guestHash: string, at = now()): Restriction | undefined {
    const { maxOpen, cooldownSeconds } = limits(eventId)
    const row = usage.get(eventId, guestHash)!
    if (Number(row.active) >= maxOpen) return { full: true }
    if (row.latest !== null) {
      const elapsed = Math.max(0, at - Number(row.latest))
      const waitSeconds = cooldownSeconds - Math.floor(elapsed / 1000)
      if (waitSeconds > 0) return { waitSeconds }
    }
    return undefined
  }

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
    ? "INSERT INTO music_requests (event_id, table_id, title, artist, guest_hash, submitted_ms) VALUES (?, '', ?, ?, ?, ?)"
    : "INSERT INTO music_requests (event_id, title, artist, guest_hash, submitted_ms) VALUES (?, ?, ?, ?, ?)")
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
  // Bounded keyset pages, never materialize the complete event to serialize a live view.
  const guestPage = db.prepare(`SELECT id,title,artist,status FROM music_requests
    WHERE event_id=? AND guest_hash=? AND (?=0 OR id<?) ORDER BY id DESC LIMIT 17`)
  const guestOpenPage = db.prepare(`SELECT id,title,artist,status FROM music_requests
    WHERE event_id=? AND guest_hash=? AND status IN ('received','reserved') AND (?=0 OR id<?) ORDER BY id DESC LIMIT 17`);
  const guestOpenCount = db.prepare("SELECT COUNT(*) AS n FROM music_requests WHERE event_id=? AND guest_hash=? AND status IN ('received','reserved')");
  const guestCount = db.prepare('SELECT COUNT(*) AS n FROM music_requests WHERE event_id=? AND guest_hash=?')
  const predicates = {open:"status IN ('received','reserved')",played:"status='played'",rejected:"status='rejected'"} as const
  type Group = keyof typeof predicates
  const groups = Object.fromEntries((Object.keys(predicates) as Group[]).map(group=>[group,{
    items:db.prepare(`SELECT id,title,artist,status FROM music_requests WHERE event_id=? AND id>? AND ${predicates[group]} ORDER BY id LIMIT ?`),
    count:db.prepare(`SELECT COUNT(*) AS n FROM music_requests WHERE event_id=? AND ${predicates[group]}`)
  }])) as Record<Group,{items:ReturnType<DatabaseSync['prepare']>;count:ReturnType<DatabaseSync['prepare']>}>
  function djPage(eventId:string,group:Group,after=0) {
    const limit=group==="open"?200:40
    const rows=groups[group].items.all(eventId,after,limit+1)
    const songs=rows.slice(0,limit)
    return {songs,total:Number(groups[group].count.get(eventId)!.n),
      next:rows.length>limit?Number(songs.at(-1)!.id):undefined}
  }


  return {
    changeStatus,
    limits,
    restriction,
    setLimits(eventId: string, settings: Limits) {
      saveLimits.run(eventId, settings.maxOpen, settings.cooldownSeconds)
    },
    guestPage(eventId:string,guestHash:string,before=0,openOnly=false) {
      const rows=(openOnly?guestOpenPage:guestPage).all(eventId,guestHash,before,before), part=rows.slice(0,16);
      return {wishes:part.map(({title,artist,status})=>({title,artist,status})),
        total:Number((openOnly?guestOpenCount:guestCount).get(eventId,guestHash)!.n),
        openTotal:Number(guestOpenCount.get(eventId,guestHash)!.n),
        next:rows.length>16?Number(part.at(-1)!.id):undefined};
    },
    djPage,
    djOverview(eventId:string) {
      const open=djPage(eventId,"open"),played=djPage(eventId,"played"),rejected=djPage(eventId,"rejected");
      return {open:open.songs,played:played.songs,rejected:rejected.songs,
        totals:{open:open.total,played:played.total,rejected:rejected.total},
        next:{open:open.next,played:played.next,rejected:rejected.next}};
    },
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
      // Keep the limit checks and insert in one write transaction, even across tabs.
      return transaction(db, () => {
        if (paused.get(eventId)) return null
        const played = duplicate.get(eventId, songKey(title), songKey(artist))?.played
        if (played !== null) return played === 1 ? 'played' : 'open'
        const at = now()
        if (request.guestHash) {
          const blocked = restriction(eventId, request.guestHash, at)
          if (blocked) return blocked
        }
        return Number(insert.run(eventId, title, artist, request.guestHash ?? null, at).lastInsertRowid)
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
