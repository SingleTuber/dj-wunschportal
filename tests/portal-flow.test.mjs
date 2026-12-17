import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { createMusicRequestStore } from "../dist/core/src/music-requests.mjs";

async function start(t, service, env) {
  const child = spawn(process.execPath, ["dist/" + service + "/src/main.mjs"], {
    env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "inherit"]
  });
  const lines = createInterface({ input: child.stdout });
  const closed = once(child, "close");
  t.after(async () => { lines.close(); child.kill(); await closed; });
  const [line] = await Promise.race([once(lines, "line", { signal: AbortSignal.timeout(10000) }),
    closed.then(() => { throw new Error(service + " vorzeitig beendet"); })]);
  return JSON.parse(line);
}

test("Tischlink, Bestätigung und DJ-Aktion über drei Prozesse", { timeout: 20000 }, async t => {
  const core = await start(t, "core", { MWP_DB_PATH: ":memory:" });
  const env = { MWP_CORE_ENDPOINT: core.endpoint, MWP_GATEWAY_PORT: "0", MWP_ADMIN_PORT: "0" };
  const guest = "http://127.0.0.1:" + (await start(t, "gateway", env)).port;
  const admin = "http://127.0.0.1:" + (await start(t, "admin", env)).port;
  function post(url, body, origin = new URL(url).origin) {
    return fetch(url, { method: "POST", headers: { origin }, body: new URLSearchParams(body),
      redirect: "manual", signal: AbortSignal.timeout(5000) });
  }
  const guestForm = await fetch(guest + "/tisch/1");
  assert.equal(guestForm.headers.get("referrer-policy"), "same-origin");
  assert.match(await guestForm.text(), /name="artist"/);
  const invalid = await post(guest + "/tisch/1", { title: " ", artist: "Band" });
  assert.equal(invalid.status, 400);
  const stream = await fetch(admin + "/ereignisse", { signal: AbortSignal.timeout(6000) });
  assert.equal(stream.headers.get("content-type"), "text/event-stream");
  const reader = stream.body.getReader();
  async function nextEvent() {
    let frame = "";
    while (!frame.includes("\n\n")) {
      const { value, done } = await reader.read();
      assert.equal(done, false);
      frame += new TextDecoder().decode(value);
    }
    return frame;
  }
  assert.match(await nextEvent(), /data: ready/);
  const created = await post(guest + "/tisch/1", { title: "Licht & Ton", artist: "<Testband>" });
  assert.equal(created.status, 303);
  assert.match(await nextEvent(), /data: changed/);
  await reader.cancel();
  assert.match(await (await fetch(guest + created.headers.get("location"))).text(), /Wunsch angekommen/);

  const adminPage = await fetch(admin + "/");
  assert.equal(adminPage.headers.get("referrer-policy"), "same-origin");
  const first = await adminPage.text();
  assert.match(first, /Offen \(1\)/);
  assert.match(first, /Licht &amp; Ton/);
  assert.match(first, /&lt;Testband&gt;/);
  const action = first.match(/action="(\/wuensche\/\d+\/gespielt)"/)[1];
  assert.equal((await post(guest + action, {})).status, 404);
  assert.equal((await post(admin + action, {}, guest)).status, 403);
  assert.equal((await post(admin + action, {})).status, 303);
  assert.equal((await post(admin + action, {})).status, 303);
  const last = await (await fetch(admin + "/")).text();
  assert.match(last, /Offen \(0\)/);
  assert.match(last, /Gespielt \(1\)/);
});

test("Vorhandene Daten übernehmen und Spielstatus je Veranstaltung speichern", () => {
  const dir = mkdtempSync(join(tmpdir(), "mwp-status-"));
  const file = join(dir, "test.sqlite");
  let db;
  try {
    db = new DatabaseSync(file);
    db.exec(`CREATE TABLE music_requests (id INTEGER PRIMARY KEY, event_id TEXT NOT NULL,
      table_id TEXT NOT NULL, title TEXT NOT NULL, artist TEXT NOT NULL);
      INSERT INTO music_requests VALUES (1, 'a', 'tisch-1', 'Licht', 'Band')`);
    const first = createMusicRequestStore(db);
    assert.equal(first.listForEvent("a", false).length, 1);
    assert.equal(first.markPlayed("b", 1), false);
    assert.equal(first.listForEvent("a", false).length, 1);
    assert.equal(first.markPlayed("a", 1), true);
    db.close();
    db = undefined;
    db = new DatabaseSync(file);
    const reopened = createMusicRequestStore(db);
    assert.equal(reopened.listForEvent("a", true)[0].title, "Licht");
    assert.deepEqual(reopened.listForEvent("a", false), []);
    assert.deepEqual(reopened.listForEvent("b", true), []);
  } finally {
    db?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("DJ pausiert und öffnet die Annahme am selben Tischlink", { timeout: 20000 }, async t => {
  const core = await start(t, "core", { MWP_DB_PATH: ":memory:" });
  const env = { MWP_CORE_ENDPOINT: core.endpoint, MWP_GATEWAY_PORT: "0", MWP_ADMIN_PORT: "0" };
  const guest = "http://127.0.0.1:" + (await start(t, "gateway", env)).port;
  const admin = "http://127.0.0.1:" + (await start(t, "admin", env)).port;
  const table = guest + "/tisch/1";
  const pause = admin + "/annahme/pausieren";
  const resume = admin + "/annahme/oeffnen";
  const song = { title: "Licht & Ton", artist: "Band" };
  function post(url, body = {}, origin = new URL(url).origin) {
    return fetch(url, { method: "POST", headers: { origin }, body: new URLSearchParams(body),
      redirect: "manual", signal: AbortSignal.timeout(5000) });
  }

  const stream = await fetch(guest + "/annahme/status", { signal: AbortSignal.timeout(12000) });
  const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
  t.after(() => reader.cancel());
  let pending = "";
  async function nextState() {
    while (!pending.includes("\n\n")) {
      const { value, done } = await reader.read();
      assert.equal(done, false);
      pending += value;
    }
    const end = pending.indexOf("\n\n");
    const frame = pending.slice(0, end);
    pending = pending.slice(end + 2);
    return frame;
  }
  assert.equal(await nextState(), "data: open");
  assert.match(await (await fetch(table)).text(), /<button class="submit">/);
  assert.equal((await post(table, song)).status, 303);
  assert.equal((await post(guest + "/annahme/pausieren")).status, 404);
  assert.equal((await post(pause, {}, guest)).status, 403);
  assert.equal((await post(pause)).status, 303);
  assert.equal(await nextState(), "data: paused");
  assert.equal((await post(pause)).status, 303);
  const closed = await (await fetch(table)).text();
  assert.match(closed, /id="pause">/);
  assert.match(closed, /action="\/tisch\/1" hidden/);
  const rejected = await post(table, song);
  assert.equal(rejected.status, 409);
  const draft = await rejected.text();
  assert.match(draft, /value="Licht &amp; Ton"/);
  assert.match(draft, /value="Band"/);
  assert.match(draft, /<button class="submit" disabled>/);
  const dj = await (await fetch(admin + "/")).text();
  assert.match(dj, /Offen \(1\)/);
  assert.match(dj, /Wunschannahme pausiert/);
  const action = dj.match(/action="(\/wuensche\/\d+\/gespielt)"/)[1];
  assert.equal((await post(admin + action)).status, 303);
  assert.equal((await post(guest + "/annahme/oeffnen")).status, 404);
  assert.equal((await post(resume, {}, guest)).status, 403);
  assert.equal((await post(table, song)).status, 409);
  assert.equal((await post(resume)).status, 303);
  assert.equal(await nextState(), "data: open");
  assert.equal((await post(resume)).status, 303);
  const replay = await post(table, song);
  assert.equal(replay.status, 422);
  assert.match(await replay.text(), /schon gespielt/);
  assert.equal((await post(table, { ...song, title: "Neuer Titel" })).status, 303);
  const final = await (await fetch(admin + "/")).text();
  assert.match(final, /Wunschannahme offen/);
  assert.match(final, /Offen \(1\)/);
  assert.match(final, /Gespielt \(1\)/);
});

test("Gleichzeitige Wünsche ergeben einen Eintrag und den passenden Hinweis für den Gast", { timeout: 20000 }, async t => {
  const core = await start(t, "core", { MWP_DB_PATH: ":memory:" });
  const env = { MWP_CORE_ENDPOINT: core.endpoint, MWP_GATEWAY_PORT: "0", MWP_ADMIN_PORT: "0" };
  const guest = "http://127.0.0.1:" + (await start(t, "gateway", env)).port;
  const admin = "http://127.0.0.1:" + (await start(t, "admin", env)).port;
  function submit(title) {
    return fetch(guest + "/tisch/1", {
      method: "POST", headers: { origin: guest }, redirect: "manual",
      body: new URLSearchParams({ title, artist: "A & B" }), signal: AbortSignal.timeout(5000)
    });
  }
  const responses = await Promise.all([submit("Große Welt"), submit("  GROẞE   WELT "), submit("große welt")]);
  assert.deepEqual(responses.map(response => response.status).sort(), [303, 422, 422]);
  for (const response of responses.filter(response => response.status === 422)) {
    const html = await response.text();
    assert.match(html, /steht schon auf der Wunschliste/);
    assert.match(html, /value="A &amp; B"/);
    assert.match(html, /<button class="submit">/);
    assert.doesNotMatch(html, /nach der Pause/);
  }
  const list = await (await fetch(admin + "/")).text();
  assert.match(list, /Offen \(1\)/);
  const action = list.match(/action="(\/wuensche\/\d+\/gespielt)"/)[1];
  const marked = await fetch(admin + action, { method: "POST", headers: { origin: admin }, redirect: "manual" });
  assert.equal(marked.status, 303);
  const again = await submit("große welt");
  assert.equal(again.status, 422);
  assert.match(await again.text(), /schon gespielt/);
  const final = await (await fetch(admin + "/")).text();
  assert.match(final, /Offen \(0\)/);
  assert.match(final, /Gespielt \(1\)/);
});

test("Pause übersteht erneutes Öffnen und gilt nur für die gewählte Veranstaltung", () => {
  const dir = mkdtempSync(join(tmpdir(), "mwp-pause-"));
  const file = join(dir, "test.sqlite");
  let db;
  try {
    db = new DatabaseSync(file);
    const store = createMusicRequestStore(db);
    assert.equal(store.isPaused("a"), false);
    assert.equal(store.setPaused("a", true), true);
    assert.equal(store.setPaused("a", true), false);
    db.close();
    db = undefined;
    db = new DatabaseSync(file);
    const reopened = createMusicRequestStore(db);
    const song = { tableId: "tisch-1", title: "Takt", artist: "Test" };
    assert.equal(reopened.isPaused("a"), true);
    assert.equal(reopened.isPaused("b"), false);
    assert.equal(typeof reopened.add({ ...song, eventId: "b" }), "number");
    assert.equal(reopened.add({ ...song, eventId: "a" }), null);
    assert.deepEqual(reopened.listForEvent("a"), []);
    assert.equal(reopened.setPaused("a", false), true);
    assert.equal(reopened.setPaused("a", false), false);
    assert.equal(typeof reopened.add({ ...song, eventId: "a" }), "number");
  } finally {
    db?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
