import { createHash } from "node:crypto";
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

// Node runs t.after hooks in registration order. A Windows child.kill() may
// terminate the Core immediately, so never stop a service while its test SSE
// readers are still open. Keep one cleanup per test/subtest, not one per resource.
const fixtures = new WeakMap();

async function bounded(work,ms=30000) {
  let timer;
  try {return await Promise.race([Promise.resolve().then(work),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error("Fixture cleanup timeout")),ms);})]);}
  finally {clearTimeout(timer);}
}
async function closeFixture({ readers, services }) {
  const errors = [];
  for (const stage of [readers.slice().reverse(), services.slice().reverse()]) {
    for (const close of stage) {
      try { await bounded(close); } catch (error) { errors.push(error); }
    }
  }
  if (errors.length) throw new AggregateError(errors, "Portal test fixture cleanup failed");
}

function fixture(t) {
  let resources = fixtures.get(t);
  if (!resources) {
    resources = { readers: [], services: [] };
    fixtures.set(t, resources);
    t.after(() => closeFixture(resources));
  }
  return resources;
}

function trackReader(t, reader) {
  let cancelling;
  const cancel = () => cancelling ??= reader.cancel();
  fixture(t).readers.push(cancel);
  return cancel;
}

test("Portal fixture cancels SSE readers before stopping dependent services", async () => {
  const actions = [];
  const resource = name => async () => { actions.push(name); };
  await closeFixture({
    readers: [resource("guest SSE"), resource("DJ SSE")],
    services: [resource("core"), resource("gateway"), resource("admin")]
  });
  assert.deepEqual(actions, ["DJ SSE", "guest SSE", "admin", "gateway", "core"]);
  // An unexpected stream error must still fail cleanup, and must not strand services.
  actions.length = 0;
  const failure = new Error("unexpected SSE failure");
  await assert.rejects(closeFixture({
    readers: [async () => { actions.push("reader failed"); throw failure; }],
    services: [resource("core"), resource("gateway")]
  }), error => error instanceof AggregateError && error.errors.length === 1 && error.errors[0] === failure);
  assert.deepEqual(actions, ["reader failed", "gateway", "core"]);
});

async function start(t, service, env) {
  const child = spawn(process.execPath, ["dist/" + service + "/src/main.mjs"], {
    env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "inherit"]
  });
  const lines = createInterface({ input: child.stdout });
  const closed = once(child, "close");
  let started=false;
  fixture(t).services.push(async () => {
    lines.close();
    if(child.exitCode===null&&child.signalCode===null)child.kill();
    let result;
    try{result=await bounded(()=>closed,20000);}
    catch(error){child.kill("SIGKILL");await bounded(()=>closed,5000);throw error;}
    if(started){
      const [code,signal]=result;
      assert(code===0||(process.platform==="win32"&&code===null&&signal==="SIGTERM"),service+" unexpected exit");
    }
  });
  const [line] = await Promise.race([once(lines, "line", { signal: AbortSignal.timeout(10000) }),
    closed.then(() => { throw new Error(service + " vorzeitig beendet"); })]);
  started=true;
  return JSON.parse(line);
}

async function launch(t, path = ":memory:") {
  const core = await start(t, "core", { MWP_DB_PATH: path });
  const env = { MWP_CORE_ENDPOINT: core.endpoint, MWP_GATEWAY_PORT: "0", MWP_ADMIN_PORT: "0" };
  const guest = "http://127.0.0.1:" + (await start(t, "gateway", env)).port;
  const adminEnv = { ...env, MWP_GATEWAY_PORT: new URL(guest).port, MWP_PUBLIC_GUEST_ORIGIN: "" };
  const admin = "http://127.0.0.1:" + (await start(t, "admin", adminEnv)).port;
  return { guest, admin, guestUrl: guest + "/wunsch" };
}

async function postForm(url, body, origin = new URL(url).origin) {
  // Independent form submissions start with a fresh browser. newGuest keeps one identity across requests.
  const headers = { origin };
  if (new URL(url).pathname === "/wunsch") {
    const page = await fetch(url);
    const cookie = page.headers.get("set-cookie");
    if (cookie) headers.cookie = cookie.split(";")[0];
    await page.body.cancel();
  }
  return fetch(url, { method: "POST", headers, body: new URLSearchParams(body),
    redirect: "manual", signal: AbortSignal.timeout(5000) });
}

async function currentId(guestUrl) {
  const html = await (await fetch(guestUrl)).text();
  const match = html.match(/name="eventId" value="([a-f0-9-]+)"/);
  assert.ok(match, "Gastformular mit Veranstaltungskennung erwartet");
  return match[1];
}

async function watchIntake(t, guest, cookie) {
  const stream = await fetch(guest + (cookie ? "/wunsch/aktuell" : "/annahme/status"), {
    headers: cookie ? { cookie } : {}, signal: AbortSignal.timeout(12000)
  });
  const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
  trackReader(t, reader);
  return nextSseState(reader);
}
function nextSseState(reader){
  let pending = "";
  return async function nextState() {
    for (;;) {
      while (!pending.includes("\n\n")) {
        const {value,done}=await reader.read();
        assert.equal(done,false,"unexpected SSE end");
        pending+=value;
        assert(pending.length<=256*1024,"SSE test parser buffer exceeded");
      }
      const end=pending.indexOf("\n\n"),frame=pending.slice(0,end);
      pending=pending.slice(end+2);
      if(frame.startsWith(":"))continue;
      assert.ok(frame.startsWith("data: "),"SSE data frame expected");
      return JSON.parse(frame.slice(6));
    }
  };
}
test("R11 SSE test reader handles fragmented, coalesced and heartbeat frames",async()=>{
 const chunks=[": heart","beat\n\nda","ta: {\"n\":1}\n\ndata: {\"n\":","2}\n\n: ignored\n\n","data: invalid\n\n"];
 const reader={async read(){return chunks.length?{value:chunks.shift(),done:false}:{done:true};}};
 const next=nextSseState(reader);
 assert.deepEqual(await next(),{n:1});
 assert.deepEqual(await next(),{n:2});
 await assert.rejects(next());
});

async function activePortal(t) {
  const portal = await launch(t);
  const started = await postForm(portal.admin + "/veranstaltung/starten", { name: "Testabend" });
  assert.equal(started.status, 303);
  const eventId = await currentId(portal.guestUrl);
  function post(url, body = {}, origin) {
    return postForm(url, { ...body, eventId }, origin);
  }
  return { ...portal, eventId, post };
}

test("Gastlink, Bestätigung und DJ-Aktion über drei Prozesse", { timeout: 20000 }, async t => {
  const { guest, admin, post } = await activePortal(t);
  const guestForm = await fetch(guest + "/wunsch");
  assert.equal(guestForm.headers.get("referrer-policy"), "same-origin");
  assert.match(await guestForm.text(), /name="artist"/);
  const invalid = await post(guest + "/wunsch", { title: " ", artist: "Band" });
  assert.equal(invalid.status, 400);
  const stream = await fetch(admin + "/ereignisse", { signal: AbortSignal.timeout(6000) });
  assert.equal(stream.headers.get("content-type"), "text/event-stream");
  const reader = stream.body.getReader();
  const cancelReader = trackReader(t, reader);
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
  const created = await post(guest + "/wunsch", { title: "Licht & Ton", artist: "<Testband>" });
  assert.equal(created.status, 303);
  assert.match(await nextEvent(), /data: changed/);
  await cancelReader();
  const cookie = created.headers.get("set-cookie").split(";")[0];
  const receipt = await fetch(guest + created.headers.get("location"), { headers: { cookie } });
  assert.match(await receipt.text(), /Eingegangen.*Dein Musikwunsch ist beim DJ angekommen/);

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

test("DJ pausiert und öffnet die Annahme am selben Gastlink", { timeout: 20000 }, async t => {
  const { guest, admin, post, guestUrl, eventId } = await activePortal(t);
  const pause = admin + "/annahme/pausieren";
  const resume = admin + "/annahme/oeffnen";
  const song = { title: "Licht & Ton", artist: "Band" };

  const nextState = await watchIntake(t, guest);
  assert.deepEqual(await nextState(), { eventId, paused: false });
  assert.match(await (await fetch(guestUrl)).text(), /<button class="submit">/);
  assert.equal((await post(guestUrl, song)).status, 303);
  assert.equal((await post(guest + "/annahme/pausieren")).status, 404);
  assert.equal((await post(pause, {}, guest)).status, 403);
  assert.equal((await post(pause)).status, 303);
  assert.deepEqual(await nextState(), { eventId, paused: true });
  assert.equal((await post(pause)).status, 303);
  const closed = await (await fetch(guestUrl)).text();
  assert.match(closed, /id="pause">/);
  assert.match(closed, /action="\/wunsch" hidden/);
  const rejected = await post(guestUrl, song);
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
  assert.equal((await post(guestUrl, song)).status, 409);
  assert.equal((await post(resume)).status, 303);
  assert.deepEqual(await nextState(), { eventId, paused: false });
  assert.equal((await post(resume)).status, 303);
  const replay = await post(guestUrl, song);
  assert.equal(replay.status, 422);
  assert.match(await replay.text(), /schon gespielt/);
  assert.equal((await post(guestUrl, { ...song, title: "Neuer Titel" })).status, 303);
  const final = await (await fetch(admin + "/")).text();
  assert.match(final, /Wunschannahme offen/);
  assert.match(final, /Offen \(1\)/);
  assert.match(final, /Gespielt \(1\)/);
});

test("Gleichzeitige Wünsche ergeben einen Eintrag und den passenden Hinweis für den Gast", { timeout: 20000 }, async t => {
  const { guest, admin, post } = await activePortal(t);
  function submit(title) {
    return post(guest + "/wunsch", { title, artist: "A & B" });
  }
  const responses = await Promise.all([submit("Große Welt"), submit("  GROẞE   WELT "), submit("große welt")]);
  assert.deepEqual(responses.map(response => response.status).sort(), [303, 422, 422]);
  for (const response of responses.filter(response => response.status === 422)) {
    const html = await response.text();
    assert.match(html, /wurde für diese Veranstaltung schon eingereicht/);
    assert.match(html, /value="A &amp; B"/);
    assert.match(html, /<button class="submit">/);
    assert.doesNotMatch(html, /nach der Pause/);
  }
  const list = await (await fetch(admin + "/")).text();
  assert.match(list, /Offen \(1\)/);
  const action = list.match(/action="(\/wuensche\/\d+\/gespielt)"/)[1];
  const marked = await post(admin + action);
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
    const song = { title: "Takt", artist: "Test" };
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

test("Start, bestätigtes Ende und erneuter Start am festen Gastlink", { timeout: 20000 }, async t => {
  const { guest, admin, guestUrl } = await launch(t);
  const begin = admin + "/veranstaltung/starten";
  const end = admin + "/veranstaltung/beenden";
  const song = { title: "Testtitel", artist: "Band" };
  const name = "Sommerfest <DJ> & Freunde";
  const nextState = await watchIntake(t, guest);
  assert.deepEqual(await nextState(), { eventId: "", paused: false });
  const idle = await (await fetch(guestUrl)).text();
  assert.match(idle, /Keine aktive Veranstaltung/);
  assert.doesNotMatch(idle, /<form/);
  assert.equal((await postForm(guestUrl, song)).status, 412);
  assert.equal((await postForm(guest + "/veranstaltung/starten", { name })).status, 404);
  assert.equal((await postForm(begin, { name }, guest)).status, 403);
  for (const invalid of ["   ", "a".repeat(101)]) {
    assert.equal((await postForm(begin, { name: invalid })).status, 400);
  }
  const starts = await Promise.all([postForm(begin, { name }), postForm(begin, { name })]);
  assert.deepEqual(starts.map(response => response.status).sort(), [303, 409]);
  const eventId = await currentId(guestUrl);
  assert.deepEqual(await nextState(), { eventId, paused: false });
  assert.equal((await postForm(guestUrl, { ...song, eventId })).status, 303);
  const dj = await (await fetch(admin + "/")).text();
  assert.match(dj, /Sommerfest &lt;DJ&gt; &amp; Freunde/);
  const mark = dj.match(/action="(\/wuensche\/\d+\/gespielt)"/)[1];
  assert.equal((await postForm(admin + mark, { eventId })).status, 303);
  assert.equal((await postForm(guestUrl, { ...song, eventId, title: "Noch offen" })).status, 303);
  const confirmation = dj.match(/href="(\/veranstaltung\/[a-f0-9-]+\/beenden)"/)[1];
  const preview = await (await fetch(admin + confirmation)).text();
  assert.match(preview, /Beenden und Wünsche löschen/);
  assert.match(preview, /Abbrechen/);
  assert.match(preview, /Offen \(1\) · Gespielt \(1\)/);
  assert.equal((await postForm(end, { eventId })).status, 400);
  const confirmed = { eventId, confirm: "yes" };
  assert.equal((await postForm(end, confirmed, guest)).status, 403);
  assert.equal((await postForm(guest + "/veranstaltung/beenden", confirmed)).status, 404);
  assert.equal(await currentId(guestUrl), eventId);
  assert.equal((await postForm(end, confirmed)).status, 303);
  assert.deepEqual(await nextState(), { eventId: "", paused: false });
  assert.match(await (await fetch(guestUrl)).text(), /Keine aktive Veranstaltung/);
  assert.equal((await postForm(guestUrl, { ...song, eventId })).status, 412);
  assert.equal((await postForm(begin, { name })).status, 303);
  const nextId = await currentId(guestUrl);
  assert.deepEqual(await nextState(), { eventId: nextId, paused: false });
  assert.notEqual(nextId, eventId);
  assert.equal((await postForm(guestUrl, { ...song, eventId })).status, 412);
  assert.equal((await postForm(guestUrl, { ...song, eventId: nextId })).status, 303);
  assert.equal((await postForm(admin + mark, { eventId })).status, 412);
  assert.equal((await postForm(admin + "/annahme/pausieren", { eventId })).status, 412);
  assert.equal((await postForm(end, confirmed)).status, 412);
  const next = await (await fetch(admin + "/")).text();
  assert.match(next, /Wunschannahme offen/);
  assert.match(next, /Offen \(1\)/);
  assert.match(next, /Gespielt \(0\)/);
  assert.doesNotMatch(next, /Noch offen/);
});

test("Neustart setzt den pausierten Abend fort und erhält das bestätigte Ende", { timeout: 30000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "mwp-restart-"));
  const file = join(dir, "abend.sqlite");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let eventId;
  await t.test("Veranstaltung starten und pausieren", async phase => {
    const { admin, guestUrl } = await launch(phase, file);
    assert.equal((await postForm(admin + "/veranstaltung/starten", { name: "Freitag" })).status, 303);
    eventId = await currentId(guestUrl);
    assert.equal((await postForm(guestUrl, { eventId, title: "Nachtzug", artist: "Band" })).status, 303);
    assert.equal((await postForm(admin + "/annahme/pausieren", { eventId })).status, 303);
  });
  await t.test("Identität, Pause und Wunsch wiederfinden und Veranstaltung beenden", async phase => {
    const { admin, guestUrl } = await launch(phase, file);
    assert.equal(await currentId(guestUrl), eventId);
    const list = await (await fetch(admin + "/")).text();
    assert.match(list, /Freitag/);
    assert.match(list, /Nachtzug/);
    assert.match(list, /Wunschannahme pausiert/);
    assert.equal((await postForm(admin + "/veranstaltung/beenden", { eventId, confirm: "yes" })).status, 303);
  });
  await t.test("Gastseite bleibt nach dem zweiten Neustart inaktiv", async phase => {
    const { admin, guestUrl } = await launch(phase, file);
    assert.match(await (await fetch(guestUrl)).text(), /Keine aktive Veranstaltung/);
    assert.match(await (await fetch(admin + "/")).text(), /Veranstaltung starten/);
  });
});

test("Ein gemeinsamer QR-Code bleibt beim Veranstaltungswechsel gültig", { timeout: 20000 }, async t => {
  const { guest, guestUrl, admin } = await launch(t);
  const qr = await (await fetch(admin + "/qr")).text();
  assert.ok(qr.includes('href="' + guestUrl + '"'));
  assert.match(qr, /Lokale Vorschau/);
  const download = await fetch(admin + "/gastlink.svg");
  assert.match(download.headers.get("content-type"), /^image\/svg\+xml/);
  const svg = await download.text();
  assert.match(svg, /<svg[\s\S]+<path/);
  assert.ok(qr.includes(svg));
  assert.equal((await fetch(guest + "/qr")).status, 404);
  for (const path of ["/", "/tisch/1"]) {
    const response = await fetch(guest + path, { redirect: "manual" });
    assert.equal(response.headers.get("location"), "/wunsch");
  }
  for (const name of ["Freitag", "Samstag"]) {
    assert.equal((await postForm(admin + "/veranstaltung/starten", { name })).status, 303);
    const eventId = await currentId(guestUrl);
    const song = { title: "Test", artist: "Band", eventId, tableId: "Tisch 99" };
    assert.equal((await postForm(guestUrl, song)).status, 303);
    // The old table URL cannot submit without the cookie scoped to /wunsch.
    assert.equal((await postForm(guest + "/tisch/1", song)).status, 400);
    assert.equal((await postForm(guestUrl, song)).status, 422);
    const list = await (await fetch(admin + "/")).text();
    assert.match(list, /Offen \(1\)/);
    assert.doesNotMatch(list, /Tisch|tisch-1/);
    assert.doesNotMatch(await (await fetch(guestUrl)).text(), /Tisch|tisch-1/);
    assert.equal(await (await fetch(admin + "/gastlink.svg")).text(), svg);
    assert.equal((await postForm(admin + "/veranstaltung/beenden", { eventId, confirm: "yes" })).status, 303);
    assert.equal(await (await fetch(admin + "/gastlink.svg")).text(), svg);
  }
});

test("Für den Ausdruck zählt die konfigurierte HTTPS-Adresse des Gästeportals", async t => {
  const { port } = await start(t, "admin", {
    MWP_ADMIN_PORT: "0", MWP_PUBLIC_GUEST_ORIGIN: "https://musik.example.org/"
  });
  const html = await (await fetch("http://127.0.0.1:" + port + "/qr")).text();
  assert.match(html, /href="https:\/\/musik\.example\.org\/wunsch"/);
  assert.doesNotMatch(html, /Lokale Vorschau|127\.0\.0\.1/);
});

async function newGuest({ guestUrl, eventId, guest }) {
  const page = await fetch(guestUrl);
  const header = page.headers.get("set-cookie");
  assert.match(header, /Path=\/wunsch; HttpOnly; SameSite=Lax/);
  const cookie = header.split(";")[0];
  return {
    cookie,
    async view() {
      const response = await fetch(guestUrl, { headers: { cookie } });
      assert.equal(response.headers.get("cache-control"), "no-store");
      return response.text();
    },
    submit(title) {
      return fetch(guestUrl, {
        method: "POST", redirect: "manual", headers: { cookie, origin: guest },
        body: new URLSearchParams({ eventId, title, artist: "Band" })
      });
    }
  };
}

test("Zwei Gäste erhalten live nur ihre eigenen Wünsche mit genau vier möglichen Status", { timeout: 20000 }, async t => {
  const portal = await activePortal(t);
  const { guest, guestUrl, eventId, admin, post } = portal;
  const a = await newGuest(portal);
  const b = await newGuest(portal);
  assert.notEqual(a.cookie, b.cookie);
  assert.equal((await post(admin + "/limits", { ...initialLimits, maxOpen: 3, cooldownSeconds: 0 })).status, 303);
  const nextA = await watchIntake(t, guest, a.cookie);
  const nextB = await watchIntake(t, guest, b.cookie);
  const empty = { eventId, paused: false, wishes: [] };
  assert.deepEqual(await nextA(), empty);
  assert.deepEqual(await nextB(), empty);
  const song = (title, status) => ({ title, artist: "Band", status });
  const first = "<Licht> & Ton";
  const second = "Nachtzug";
  assert.equal((await a.submit(first)).status, 303);
  assert.deepEqual(await nextA(), { ...empty, wishes: [song(first, "received")] });
  assert.equal((await b.submit(second)).status, 303);
  assert.deepEqual(await nextB(), { ...empty, wishes: [song(second, "received")] });
  const mine = await a.view();
  assert.match(mine, /&lt;Licht&gt; &amp; Ton/);
  assert.match(mine, /Eingegangen/);
  assert.doesNotMatch(mine, /Nachtzug|Wartezeit|Warteschlange|Position|Platz|<Licht>|mwp_guest/);
  const dj = await (await fetch(admin + "/")).text();
  assert.match(dj, /action="\/wuensche\/1\/vormerken"/);
  assert.match(dj, /action="\/wuensche\/2\/ablehnen"/);
  assert.doesNotMatch(dj, /mwp_guest|guest_hash|[0-9a-f]{64}/);
  const action = (id, name) => "/wuensche/" + id + "/" + name;
  assert.equal((await post(guest + action(1, "vormerken"))).status, 404);
  assert.equal((await post(admin + action(2, "ablehnen"), {}, guest)).status, 403);
  assert.equal((await post(admin + action(1, "vormerken"))).status, 303);
  assert.deepEqual(await nextA(), { ...empty, wishes: [song(first, "reserved")] });
  assert.match(await a.view(), /Vorgemerkt.*Der DJ hat deinen Musikwunsch vorgemerkt/);
  assert.equal((await post(admin + action(1, "gespielt"))).status, 303);
  assert.deepEqual(await nextA(), { ...empty, wishes: [song(first, "played")] });
  assert.match(await a.view(), /Gespielt.*Dein Musikwunsch wurde gespielt/);
  assert.equal((await post(admin + action(2, "ablehnen"))).status, 303);
  assert.deepEqual(await nextB(), { ...empty, wishes: [song(second, "rejected")] });
  const rejected = await b.view();
  assert.match(rejected, /Abgelehnt.*Dein Musikwunsch kann heute leider nicht berücksichtigt werden/);
  assert.doesNotMatch(rejected, /Licht/);
  assert.equal((await post(admin + action(1, "ablehnen"))).status, 409);
  assert.equal((await post(admin + action(2, "gespielt"))).status, 409);
  const duplicate = await a.submit(second);
  assert.equal(duplicate.status, 422);
  const warning = await duplicate.text();
  assert.match(warning, /schon eingereicht/);
  assert.doesNotMatch(warning, /Abgelehnt/);
  assert.equal((await a.submit("Sommer")).status, 303);
  const both = [song("Sommer", "received"), song(first, "played")];
  assert.deepEqual(await nextA(), { ...empty, wishes: both });
  assert.equal((await post(admin + "/annahme/pausieren")).status, 303);
  assert.deepEqual(await nextA(), { eventId, paused: true, wishes: both });
  assert.deepEqual(await nextB(), { eventId, paused: true, wishes: [song(second, "rejected")] });
  const tampered = await fetch(guestUrl, { headers: {
    cookie: a.cookie.slice(0, -1) + (a.cookie.endsWith("a") ? "b" : "a"),
    "x-guest-hash": createHash("sha256").update(b.cookie.split("=")[1]).digest("hex")
  } });
  assert.doesNotMatch(await tampered.text(), /Sommer|Licht|Nachtzug/);
});

test("Veranstaltungsende leert die persönliche Ansicht und wechselt die Gastkennung", { timeout: 20000 }, async t => {
  const portal = await activePortal(t);
  const { guest, guestUrl, admin, post } = portal;
  const a = await newGuest(portal);
  assert.equal((await a.submit("Freitag")).status, 303);
  const next = await watchIntake(t, guest, a.cookie);
  assert.equal((await next()).wishes[0].title, "Freitag");
  assert.equal((await post(admin + "/veranstaltung/beenden", { confirm: "yes" })).status, 303);
  assert.deepEqual(await next(), { eventId: "", paused: false });
  const idle = await fetch(guestUrl, { headers: { cookie: a.cookie } });
  assert.match(idle.headers.get("set-cookie"), /Max-Age=0/);
  assert.equal((await postForm(admin + "/veranstaltung/starten", { name: "Samstag" })).status, 303);
  const fresh = await fetch(guestUrl, { headers: { cookie: a.cookie } });
  assert.notEqual(fresh.headers.get("set-cookie").split(";")[0], a.cookie);
  assert.doesNotMatch(await fresh.text(), /Freitag/);
  assert.equal((await a.submit("Veraltet")).status, 412);
  const b = await newGuest({ ...portal, eventId: await currentId(guestUrl) });
  assert.equal((await b.submit("Samstag")).status, 303);
  assert.equal((await post(admin + "/wuensche/1/ablehnen")).status, 412);
  assert.doesNotMatch(await a.view(), /Samstag/);
  assert.match(await b.view(), /Eingegangen/);
});

test("Mindestabstand gilt nur für den eigenen Gast, Entwurf bleibt bei 429 erhalten", { timeout: 20000 }, async t => {
  const portal = await activePortal(t);
  const a = await newGuest(portal);
  const b = await newGuest(portal);
  assert.equal((await a.submit("A")).status, 303);
  const blocked = await a.submit("A & B");
  assert.equal(blocked.status, 429);
  const retry = Number(blocked.headers.get("retry-after"));
  assert.ok(retry > 0 && retry <= 60);
  const html = await blocked.text();
  assert.match(html, /value="A &amp; B"/);
  assert.match(html, /nächsten Wunsch in/);
  assert.match(html, /class="submit" disabled/);
  assert.equal((await b.submit("B")).status, 303);
  const missing = await fetch(portal.guestUrl, {
    method: "POST", headers: { origin: portal.guest }, redirect: "manual",
    body: new URLSearchParams({ eventId: portal.eventId, title: "Ohne Cookie", artist: "Band" })
  });
  assert.equal(missing.status, 400);
  const dj = await (await fetch(portal.admin + "/liste")).text();
  assert.match(dj, /Offen \(2\)/);
  assert.doesNotMatch(dj, /Ohne Cookie|A &amp; B/);
});

const initialLimits = { expectedMaxOpen: 3, expectedCooldownSeconds: 60 };

test("Nur der DJ darf gültige Wunschlimits für die aktive Veranstaltung ändern", { timeout: 20000 }, async t => {
  const { guest, admin, eventId, post } = await activePortal(t);
  const url = admin + "/limits";
  const values = { ...initialLimits, maxOpen: 4, cooldownSeconds: 30 };
  assert.equal((await fetch(guest + "/limits")).status, 404);
  assert.equal((await post(guest + "/limits", values)).status, 404);
  assert.equal((await post(url, values, guest)).status, 403);
  for (const invalid of [{ maxOpen: 0 }, { maxOpen: 51 }, { maxOpen: "2.5" }, { cooldownSeconds: -1 },
    { cooldownSeconds: 3601 }, { cooldownSeconds: "" }, { cooldownSeconds: "1e2" }]) {
    assert.equal((await post(url, { ...values, ...invalid })).status, 400);
  }
  const repeated = new URLSearchParams({ ...values, eventId });
  repeated.append("maxOpen", "2");
  assert.equal((await postForm(url, repeated)).status, 400);
  const initial = await (await fetch(url)).text();
  assert.match(initial, /name="maxOpen"[^>]*value="3"/);
  assert.match(initial, /name="cooldownSeconds"[^>]*value="60"/);
  assert.equal((await post(url, values)).status, 303);
  assert.match(await (await fetch(url)).text(), /name="maxOpen"[^>]*value="4"/);
  assert.equal((await post(admin + "/veranstaltung/beenden", { confirm: "yes" })).status, 303);
  assert.equal((await postForm(admin + "/veranstaltung/starten", { name: "Neu" })).status, 303);
  assert.equal((await post(url, values)).status, 412);
  assert.match(await (await fetch(url)).text(), /name="cooldownSeconds"[^>]*value="60"/);
});

test("Parallele Tabs, live geänderte Limits und Freigabe bei Ablehnung", { timeout: 20000 }, async t => {
  const portal = await activePortal(t);
  const { admin, guest, post } = portal;
  const a = await newGuest(portal);
  const settings = (maxOpen, expected) => post(admin + "/limits", { ...expected, maxOpen, cooldownSeconds: 0 });
  assert.equal((await a.submit("Erster")).status, 303);
  const next = await watchIntake(t, guest, a.cookie);
  assert.ok((await next()).restriction.waitSeconds > 0);
  assert.equal((await settings(2, initialLimits)).status, 303);
  assert.equal((await next()).restriction, undefined);
  const pair = await Promise.all([a.submit("Zweiter"), a.submit("Dritter")]);
  assert.deepEqual(pair.map(r => r.status).sort(), [303, 429]);
  const full = await next();
  assert.deepEqual(full.restriction, { full: true });
  assert.equal(full.wishes.length, 2);
  assert.equal((await settings(1, { expectedMaxOpen: 2, expectedCooldownSeconds: 0 })).status, 303);
  assert.equal((await next()).wishes.length, 2);
  assert.match(await a.view(), /Limit für offene Wünsche erreicht/);
  assert.equal((await post(admin + "/wuensche/1/ablehnen")).status, 303);
  assert.deepEqual((await next()).restriction, { full: true });
  assert.equal((await post(admin + "/wuensche/2/gespielt")).status, 303);
  assert.equal((await next()).restriction, undefined);
  assert.equal((await a.submit("Wieder frei")).status, 303);
});

function limitForm(html) {
  const values = Object.fromEntries([...html.matchAll(/<input [^>]*name="(\w+)"[^>]*value="([^"]*)"/g)]
    .map(([, key, value]) => [key, value]));
  assert.ok(values.eventId);
  return values;
}

test("Zwei DJ-Tabs benötigen nach konkurrierender Änderung eine bewusste Bestätigung", async t => {
  const { admin } = await activePortal(t);
  const url = admin + "/limits";
  const read = async () => limitForm(await (await fetch(url)).text());
  const a = await read();
  const b = await read();
  assert.equal((await postForm(url, { ...a, maxOpen: 6 })).status, 303);
  const conflict = await postForm(url, { ...b, cooldownSeconds: 10 });
  assert.equal(conflict.status, 409);
  const html = await conflict.text();
  assert.match(html, /role="alert"/);
  assert.match(html, /6 offene Wünsche, 60 s/);
  const proposed = limitForm(html);
  assert.deepEqual(proposed, { ...b, expectedMaxOpen: "6", maxOpen: "6", cooldownSeconds: "10" });
  assert.deepEqual(await read(), { ...proposed, cooldownSeconds: "60" });
  assert.equal((await postForm(url, proposed)).status, 303);
  assert.deepEqual(await read(), { ...proposed, expectedCooldownSeconds: "10" });
  assert.equal((await postForm(url, proposed)).status, 409);
});

test("Nur ein gleichzeitiger Speicherversuch gewinnt und der Vergleich ist zwingend", async t => {
  const { admin, eventId, post } = await activePortal(t);
  const url = admin + "/limits";
  const change = { maxOpen: 5, cooldownSeconds: 60 };
  assert.equal((await post(url, change)).status, 400);
  assert.equal((await post(url, { ...change, expectedMaxOpen: 3 })).status, 400);
  assert.equal((await post(url, { ...change, ...initialLimits, expectedCooldownSeconds: -1 })).status, 400);
  const duplicate = new URLSearchParams({ eventId, ...change, ...initialLimits });
  duplicate.append("expectedMaxOpen", "3");
  assert.equal((await postForm(url, duplicate)).status, 400);
  const results = await Promise.all([5, 6].map(maxOpen => post(url, { ...initialLimits, ...change, maxOpen })));
  assert.deepEqual(results.map(r => r.status).sort(), [303, 409]);
  const saved = limitForm(await (await fetch(url)).text());
  assert.equal(saved.maxOpen, results[0].status === 303 ? "5" : "6");
  assert.equal(saved.cooldownSeconds, "60");
});

test("Nur neu vergebene Gastkennungen lösen einen Tab-Abgleich aus", { timeout: 20000 }, async t => {
  const { guestUrl } = await activePortal(t);
  const [a, b] = await Promise.all([fetch(guestUrl), fetch(guestUrl)]);
  const cookies = [a, b].map(r => r.headers.get("set-cookie").split(";")[0]);
  assert.notEqual(cookies[0], cookies[1]);
  for (const res of [a, b]) {
    const html = await res.text();
    assert.match(html, /data-new-guest/);
    for (const c of cookies) assert.ok(!html.includes(c.split("=")[1]));
  }
  const known = await fetch(guestUrl, { headers: { cookie: cookies[1] } });
  assert.doesNotMatch(await known.text(), /data-new-guest/);
});

test("Mehrdeutige Altdatei bleibt bei abgebrochenem Core-Start unverändert", { timeout: 20000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "mwp-choice-"));
  const file = join(dir, "abend.sqlite");
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
  const db = new DatabaseSync(file);
  try {
    db.exec(`CREATE TABLE music_requests (id INTEGER PRIMARY KEY, event_id TEXT NOT NULL, title TEXT NOT NULL, artist TEXT NOT NULL);
      INSERT INTO music_requests VALUES (1, 'Erster', 'Test A', 'Band'), (2, 'Zweiter', 'Test B', 'Band')`);
  } finally {
    db.close();
  }
  const { readFileSync } = await import("node:fs");
  const { spawnSync } = await import("node:child_process");
  const before = readFileSync(file);
  const result = spawnSync(process.execPath, ["dist/core/src/main.mjs"], {
    env: { ...process.env, MWP_DB_PATH: file, MWP_EVENT_ID: "" }, encoding: "utf8", timeout: 5000
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Altbestand nicht eindeutig/);
  assert.doesNotMatch(result.stderr, /Test A|Test B|Erster|Zweiter/);
  assert.deepEqual(readFileSync(file), before);
  // The subtest closes both processes before the parent removes the SQLite file on Windows.
  await t.test("Explizite Auswahl übernimmt nur den gewählten Abend", async phase => {
    const core = await start(phase, "core", { MWP_DB_PATH: file, MWP_EVENT_ID: "Zweiter" });
    const { port } = await start(phase, "admin", { MWP_CORE_ENDPOINT: core.endpoint, MWP_ADMIN_PORT: "0" });
    const html = await (await fetch("http://127.0.0.1:" + port + "/liste")).text();
    assert.match(html, /Test B/);
    assert.doesNotMatch(html, /Test A/);
  });
});

test("Abgesenktes Maximum und Restfrist gelten nacheinander auch bei Vormerkung", { timeout: 20000 }, async t => {
  const portal = await activePortal(t);
  const { admin, post } = portal;
  const a = await newGuest(portal);
  assert.match(await (await fetch(admin + "/limits")).text(), /je Browserprofil/);
  assert.match(await (await fetch(admin + "/liste")).text(), /je Browserprofil/);
  assert.equal((await post(admin + "/limits", { ...initialLimits, maxOpen: 3, cooldownSeconds: 0 })).status, 303);
  assert.equal((await a.submit("Eins")).status, 303);
  assert.equal((await a.submit("Zwei")).status, 303);
  assert.equal((await post(admin + "/wuensche/1/vormerken")).status, 303);
  assert.equal((await post(admin + "/limits", { expectedMaxOpen: 3, expectedCooldownSeconds: 0,
    maxOpen: 1, cooldownSeconds: 60 })).status, 303);
  assert.match(await a.view(), /Vorgemerkte Wünsche zählen mit/);
  assert.equal((await post(admin + "/wuensche/2/ablehnen")).status, 303);
  assert.match(await a.view(), /Limit für offene Wünsche erreicht/);
  assert.equal((await post(admin + "/wuensche/1/gespielt")).status, 303);
  const html = await a.view();
  assert.match(html, /nächsten Wunsch in [1-9][0-9]? s/);
  assert.match(html, /class="submit" disabled/);
  assert.equal((await a.submit("Drei")).status, 429);
});
