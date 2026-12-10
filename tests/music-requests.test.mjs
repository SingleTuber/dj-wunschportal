import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createMusicRequestStore } from '../dist/core/src/music-requests.mjs'

test('Wunsch von Tisch 1 bleibt nach Wiedereroeffnen nur im eigenen Event sichtbar', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mwp-core-'))
  const file = join(dir, 'test.sqlite')
  const request = {
    eventId: 'event-a',
    tableId: 'tisch-1',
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
