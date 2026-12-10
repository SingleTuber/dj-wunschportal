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
