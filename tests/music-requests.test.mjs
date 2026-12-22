import { createEventStore } from "../dist/core/src/events.mjs"
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createMusicRequestStore } from '../dist/core/src/music-requests.mjs'

test('Musikwunsch bleibt nach Wiedereroeffnen nur im eigenen Event sichtbar', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mwp-core-'))
  const file = join(dir, 'test.sqlite')
  const request = {
    eventId: 'event-a',
    title: 'Testlied',
    artist: 'Testband'
  }
  let db
  try {
    db = new DatabaseSync(file)
    const store = createMusicRequestStore(db)
    const id = store.add(request)
    assert.throws(() => store.add({ ...request, title: '   ' }), /Titel fehlt/)
    db.close()
    db = undefined

    db = new DatabaseSync(file)
    const reopened = createMusicRequestStore(db)
    assert.deepEqual(reopened.listForEvent('event-a'), [{ id, ...request }])
    assert.deepEqual(reopened.listForEvent('event-b'), [])
  } finally {
    db?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Titel und Interpret zählen pro Veranstaltung für alle Gäste', () => {
  const db = new DatabaseSync(':memory:')
  try {
    const store = createMusicRequestStore(db)
    const song = { eventId: 'a', title: 'Über den Wolken', artist: 'Reinhard Mey' }
    const id = store.add(song)
    assert.equal(typeof id, 'number')
    const variant = { ...song, title: ' U\u0308BER  den Wolken ', artist: ' reinhard\u00a0MEY ' }
    assert.equal(store.add(variant), 'open')
    assert.deepEqual(store.listForEvent('a'), [{ id, ...song }])
    assert.equal(store.markPlayed('a', id), true)
    assert.equal(store.add(variant), 'played')
    assert.equal(typeof store.add({ ...variant, eventId: 'b' }), 'number')
    assert.equal(typeof store.add({ ...song, artist: 'Andere Band' }), 'number')
    assert.equal(typeof store.add({ ...song, title: 'Über den Wolken (Live)' }), 'number')
  } finally {
    db.close()
  }
})

test('Bestehende Mehrfacheinträge bleiben erhalten, gespielt hat Vorrang', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mwp-legacy-'))
  const file = join(dir, 'test.sqlite')
  let db
  try {
    db = new DatabaseSync(file)
    db.exec(`CREATE TABLE music_requests (id INTEGER PRIMARY KEY, event_id TEXT NOT NULL,
      table_id TEXT NOT NULL, title TEXT NOT NULL, artist TEXT NOT NULL);
      INSERT INTO music_requests VALUES (1, 'a', 'tisch-1', 'Test', 'Band'), (2, 'a', 'tisch-2', 'TEST', 'band');
      CREATE TABLE played_music_requests (request_id INTEGER PRIMARY KEY);
      INSERT INTO played_music_requests VALUES (1)`)
    const song = { eventId: 'a', title: 'Test', artist: 'Band' }
    const store = createMusicRequestStore(db)
    assert.equal(store.add(song), 'played')
    const newId = store.add({ ...song, title: 'Neuer Wunsch' })
    assert.equal(db.prepare('SELECT table_id FROM music_requests WHERE id = ?').get(newId).table_id, '')
    assert.equal(db.prepare('SELECT table_id FROM music_requests WHERE id = 1').get().table_id, 'tisch-1')
    assert.ok(store.listForEvent('a').every(row => !('tableId' in row)))
    db.close()
    db = undefined
    db = new DatabaseSync(file)
    const reopened = createMusicRequestStore(db)
    assert.equal(reopened.add(song), 'played')
    assert.equal(reopened.listForEvent('a').length, 3)
    assert.equal(reopened.listForEvent('a', true).length, 1)
  } finally {
    db?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Übernahme, Neustart und atomare Bereinigung einer Veranstaltung', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mwp-event-'))
  const file = join(dir, 'test.sqlite')
  let db
  try {
    db = new DatabaseSync(file)
    const legacy = createMusicRequestStore(db)
    const eventId = 'Lokale Veranstaltung'
    const song = { eventId, title: 'Alt', artist: 'Band' }
    const id = legacy.add(song)
    legacy.markPlayed(eventId, id)
    legacy.add({ ...song, title: 'Offen' })
    legacy.setPaused(eventId, true)
    legacy.add({ ...song, eventId: 'anderer Bestand' })
    const events = createEventStore(db, eventId)
    const event = events.current()
    assert.equal(event.name, eventId)
    assert.equal(legacy.isPaused(event.id), true)
    assert.equal(legacy.listForEvent(event.id, true).length, 1)
    db.close()
    db = undefined
    db = new DatabaseSync(file)
    const store = createMusicRequestStore(db)
    const resumed = createEventStore(db)
    assert.deepEqual(resumed.current(), event)
    assert.equal(store.isPaused(event.id), true)
    db.exec(`CREATE TEMP TRIGGER fail_end BEFORE DELETE ON active_event
      BEGIN SELECT RAISE(ABORT, 'Testabbruch'); END`)
    assert.throws(() => resumed.end(event.id), /Testabbruch/)
    assert.deepEqual(resumed.current(), event)
    assert.equal(store.isPaused(event.id), true)
    assert.equal(store.listForEvent(event.id).length, 2)
    assert.equal(store.listForEvent(event.id, true).length, 1)
    db.exec('DROP TRIGGER fail_end')
    assert.equal(resumed.end(event.id), true)
    assert.equal(store.listForEvent(event.id).length, 0)
    assert.equal(store.isPaused(event.id), false)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM played_music_requests').get().n, 0)
    assert.equal(store.listForEvent('anderer Bestand').length, 1)
    db.close()
    db = undefined
    db = new DatabaseSync(file)
    createMusicRequestStore(db)
    assert.equal(createEventStore(db).current(), null)
  } finally {
    db?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Persönliche Status überstehen Neustart und werden mit der Veranstaltung gelöscht', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mwp-personal-'))
  const file = join(dir, 'test.sqlite')
  let db
  try {
    db = new DatabaseSync(file)
    const store = createMusicRequestStore(db)
    const events = createEventStore(db)
    events.start('Abend')
    const eventId = events.current().id
    const guestHash = 'a'.repeat(64)
    const song = { eventId, artist: 'Band', title: 'Altbestand' }
    store.add(song)
    store.setLimits(eventId, { maxOpen: 3, cooldownSeconds: 0 })
    const first = store.add({ ...song, title: 'Eins', guestHash })
    const second = store.add({ ...song, title: 'Zwei', guestHash })
    store.changeStatus(eventId, first, 'reserved')
    store.changeStatus(eventId, second, 'rejected')
    db.close()
    db = undefined
    db = new DatabaseSync(file)
    const reopened = createMusicRequestStore(db)
    assert.deepEqual(reopened.forGuest(eventId, guestHash).map(row => ({ ...row })), [
      { title: 'Zwei', artist: 'Band', status: 'rejected' },
      { title: 'Eins', artist: 'Band', status: 'reserved' }
    ])
    assert.deepEqual(reopened.forGuest(eventId, 'b'.repeat(64)), [])
    assert.deepEqual(reopened.forGuest('andere Veranstaltung', guestHash), [])
    assert.equal(reopened.forDj(eventId).open.length, 2)
    assert.equal(reopened.forDj(eventId).rejected.length, 1)
    assert.equal(createEventStore(db).end(eventId), true)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM music_requests WHERE guest_hash IS NOT NULL').get().n, 0)
  } finally {
    db?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('60 Sekunden ab Erfolg, keine Verlängerung durch Fehler, Pause oder Statuswechsel', () => {
  const db = new DatabaseSync(':memory:')
  try {
    let ms = 0
    const store = createMusicRequestStore(db, () => ms)
    const request = { eventId: 'abend', guestHash: 'A', title: 'Eins', artist: 'Band' }
    const next = { ...request, title: 'Zwei' }
    const id = store.add(request)
    assert.equal(typeof id, 'number')
    assert.deepEqual(store.limits('abend'), { maxOpen: 3, cooldownSeconds: 60 })
    ms = 10000
    assert.deepEqual(store.add(next), { waitSeconds: 50 })
    assert.equal(store.add(request), 'open')
    assert.throws(() => store.add({ ...request, title: '' }), /Titel fehlt/)
    store.setPaused('abend', true)
    assert.equal(store.add(next), null)
    store.setPaused('abend', false)
    store.changeStatus('abend', id, 'rejected')
    ms = 59999
    assert.deepEqual(store.add(next), { waitSeconds: 1 })
    assert.equal(typeof store.add({ ...next, guestHash: 'B', title: 'Anderer Gast' }), 'number')
    assert.equal(typeof store.add({ ...next, eventId: 'andere' }), 'number')
    ms = 60000
    assert.equal(typeof store.add(next), 'number')
    assert.deepEqual(store.restriction('abend', 'A'), { waitSeconds: 60 })
  } finally {
    db.close()
  }
})

test('Drei gleichzeitig offene Wünsche inklusive Vormerkungen, kein Gesamtlimit', () => {
  const db = new DatabaseSync(':memory:')
  try {
    let ms = 0
    const store = createMusicRequestStore(db, () => ms)
    const add = title => store.add({ title, artist: 'Band', guestHash: 'A', eventId: 'abend' })
    const first = add('Eins')
    store.changeStatus('abend', first, 'reserved')
    ms += 60000
    const second = add('Zwei')
    ms += 60000
    assert.equal(typeof add('Drei'), 'number')
    ms += 60000
    assert.deepEqual(add('Vier'), { full: true })
    store.changeStatus('abend', first, 'played')
    assert.equal(typeof add('Vier'), 'number')
    store.changeStatus('abend', second, 'rejected')
    assert.deepEqual(add('Fünf'), { waitSeconds: 60 })
    ms += 60000
    assert.equal(typeof add('Fünf'), 'number')
    assert.equal(store.forGuest('abend', 'A').length, 5)
    assert.equal(store.forDj('abend').open.length, 3)
  } finally {
    db.close()
  }
})

test('CORE-06-Bestand, individuelle Limits und Sperrfrist überstehen Neustart bis zum Eventende', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mwp-limits-'))
  let db
  try {
    const file = join(dir, 'test.sqlite')
    db = new DatabaseSync(file)
    db.exec(`CREATE TABLE music_requests (id INTEGER PRIMARY KEY, event_id TEXT NOT NULL,
      title TEXT NOT NULL, artist TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'received', guest_hash TEXT);
      INSERT INTO music_requests VALUES (1, 'Alt', 'Bestand', 'Band', 'reserved', 'A')`)
    const store = createMusicRequestStore(db, () => 5000)
    const eventId = createEventStore(db).current().id
    const request = { eventId, guestHash: 'A', title: 'Neu', artist: 'Band' }
    store.setLimits(eventId, { maxOpen: 1, cooldownSeconds: 90 })
    assert.deepEqual(store.add(request), { full: true })
    store.changeStatus(eventId, 1, 'played')
    const id = store.add(request)
    assert.equal(typeof id, 'number')
    store.changeStatus(eventId, id, 'played')
    db.close()
    db = undefined
    db = new DatabaseSync(file)
    const reopened = createMusicRequestStore(db, () => 15000)
    const events = createEventStore(db)
    assert.deepEqual(reopened.limits(eventId), { maxOpen: 1, cooldownSeconds: 90 })
    assert.deepEqual(reopened.restriction(eventId, 'A'), { waitSeconds: 80 })
    assert.equal(events.end(eventId), true)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM submission_limits').get().n, 0)
    assert.equal(reopened.restriction(eventId, 'A'), undefined)
    events.start('Neuer Abend')
    assert.deepEqual(reopened.limits(events.current().id), { maxOpen: 3, cooldownSeconds: 60 })
  } finally {
    db?.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Mehrere Altveranstaltungen benötigen auch beim früheren Standardnamen eine bewusste Auswahl', () => {
  const db = new DatabaseSync(':memory:')
  try {
    const store = createMusicRequestStore(db)
    store.add({ eventId: 'Lokale Veranstaltung', title: 'Alt', artist: 'Band' })
    store.setPaused('Zweite', true)
    store.setLimits('Zweite', { maxOpen: 4, cooldownSeconds: 30 })
    for (const name of [undefined, 'Unbekannt']) {
      assert.throws(() => createEventStore(db, name), /MWP_EVENT_ID/)
      assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='active_event'").get(), undefined)
      assert.equal(store.isPaused('Zweite'), true)
      assert.equal(store.listForEvent('Lokale Veranstaltung').length, 1)
    }
    const events = createEventStore(db, 'Zweite')
    const event = events.current()
    assert.equal(event.name, 'Zweite')
    assert.deepEqual(store.limits(event.id), { maxOpen: 4, cooldownSeconds: 30 })
    assert.equal(store.isPaused(event.id), true)
    assert.equal(createEventStore(db, 'Lokale Veranstaltung').current().id, event.id)
    assert.equal(events.end(event.id), true)
    assert.equal(createEventStore(db, 'Lokale Veranstaltung').current(), null)
    assert.equal(store.listForEvent('Lokale Veranstaltung').length, 1)
  } finally {
    db.close()
  }
})
