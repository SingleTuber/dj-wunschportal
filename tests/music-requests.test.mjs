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
    const events = createEventStore(db)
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
