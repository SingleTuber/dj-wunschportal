import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { submissionScript } from "../dist/gateway/src/personal.mjs";
import { liveScript } from "../dist/admin/src/live.mjs";

// Exercise the delivered browser scripts without a network or real delays.
function browser(script, { fetch, elements = {}, replace, BroadcastChannel, sessionStorage, scrollTo } = {}) {
  const sources = [];
  class EventSource {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 2;
    readyState = EventSource.CONNECTING;
    constructor(url) { this.url = url; sources.push(this); }
    close() { this.readyState = EventSource.CLOSED; }
    send(data) { this.readyState = EventSource.OPEN; return this.onmessage({ data }); }
  }
  const timeouts = new Map();
  const target = {
    innerHTML: "initial", addEventListener() {},
    querySelector: () => null, querySelectorAll: () => [],
    replaceChildren(content) { this.innerHTML = content?.innerHTML ?? ""; }
  };
  const warning = { hidden: true };
  const connection = { hidden: true };
  const reconnect = {};
  const nodes = { "#connection": connection, "#reconnect": reconnect, "#wishes": target, "#list-warning": warning, ...elements };
  const window = Object.assign(new EventTarget(), { scrollTo });
  const document = Object.assign(new EventTarget(), {
    querySelector: key => nodes[key] ?? null,
    createElement(tag) {
      assert.equal(tag, "template");
      return { get content() { return this; }, querySelector: () => null };
    }
  });
  runInNewContext(script, {
    window, BroadcastChannel, sessionStorage,
    document, fetch, EventSource, location: { replace }, AbortSignal, performance,
    setTimeout(fn, delay) { timeouts.set(fn, delay); return fn; },
    clearTimeout(id) { timeouts.delete(id); }
  });
  function tick() {
    assert.equal(timeouts.size, 1);
    const [fn] = timeouts.keys();
    timeouts.delete(fn);
    return fn();
  }
  return { document, window, target, warning, connection, reconnect, sources, timeouts, tick };
}

for (const failure of ["503", "Netzfehler"]) {
  test("DJ-Liste holt nach " + failure + " den letzten Wunsch ohne weiteres Signal nach", async () => {
    let calls = 0;
    const b = browser(liveScript, { fetch: async () => {
      if (++calls > 1) return new Response("Gamma");
      if (failure === "503") return new Response("", { status: 503 });
      throw new TypeError("offline");
    } });
    await b.sources[0].send("changed");
    assert.equal(b.target.innerHTML, "initial");
    assert.equal(b.warning.hidden, false);
    await b.tick();
    assert.equal(b.target.innerHTML, "Gamma");
    assert.equal(b.warning.hidden, true);
    assert.equal(b.timeouts.size, 0);
  });
}

test("DJ-Liste verwirft verspätete Antworten und begrenzt Wiederholungen", async () => {
  const delayed = Promise.withResolvers();
  let calls = 0;
  const b = browser(liveScript, { fetch: async () => {
    if (++calls === 1) return { ok: true, text: () => delayed.promise };
    if (calls < 10) return new Response("", { status: 503 });
    return new Response("Neu");
  } });
  const first = b.sources[0].send("ready");
  await Promise.resolve();
  await b.sources[0].send("changed");
  const delays = [];
  for (let i = 0; i < 7; i++) {
    delays.push([...b.timeouts.values()][0]);
    await b.tick();
  }
  assert.ok(delays[0] > 0 && delays[1] > delays[0]);
  assert.ok(delays.at(-1) <= 30000);
  await b.sources[0].send("changed");
  delayed.resolve("Alt");
  await first;
  assert.equal(b.target.innerHTML, "Neu");
  assert.equal(b.timeouts.size, 0);
  assert.equal(b.warning.hidden, true);
});

for (const [script, url, data] of [
  [submissionScript, "/wunsch/aktuell", '{"eventId":"","paused":false}'],
  [liveScript, "/ereignisse", "ready"]
]) {
  test(url + " verbindet nach endgültigem Fehler neu und respektiert den Browser-Retry", async () => {
    const b = browser(script, { fetch: async () => new Response("Aktuell") });
    const first = b.sources[0];
    assert.equal(first.url, url);
    first.close();
    first.onerror();
    assert.equal(b.connection.hidden, false);
    b.tick();
    const second = b.sources[1];
    assert.equal(second.url, url);
    second.onerror(); // CONNECTING: the browser is already reconnecting
    assert.equal(b.timeouts.size, 0);
    assert.equal(b.sources.length, 2);
    assert.equal(b.connection.hidden, false);
    await second.send(data);
    assert.equal(b.connection.hidden, true);
    if (script === liveScript) assert.equal(b.target.innerHTML, "Aktuell");
    second.close();
    second.onerror();
    b.reconnect.onclick();
    assert.equal(b.timeouts.size, 0);
    assert.equal(b.sources.length, 3);
    await b.sources[2].send(data);
    second.onerror(); // stale error after manual reconnect
    assert.equal(b.connection.hidden, true);
    assert.equal(b.timeouts.size, 0);
  });
}

test("Nach Unterbrechung werden Pause und Eventwechsel ohne Absenden übernommen", () => {
  const button = {};
  const pause = { hidden: false };
  const form = { querySelector: () => button, title: "Entwurf", hidden: true };
  const mine = { dataset: { event: "abc" }, querySelector: () => ({ replaceChildren() {} }),
    remove() { this.removed = true; } };
  let redirect;
  const b = browser(submissionScript, {
    elements: { form, "#mine": mine, "#pause": pause, "#limit": { dataset: { wait: "0" } } },
    replace(url) { redirect = url; }
  });
  const first = b.sources[0];
  first.send('{"eventId":"abc","paused":true}');
  assert.equal(button.disabled, true);
  first.close();
  first.onerror();
  b.tick();
  const next = b.sources[1];
  next.send('{"eventId":"abc","paused":false}');
  assert.equal(button.disabled, false);
  assert.equal(form.hidden, false);
  assert.equal(form.title, "Entwurf");
  assert.equal(redirect, undefined);
  next.send('{"eventId":"neu","paused":false}');
  assert.equal(next.readyState, 2);
  assert.equal(mine.removed, true);
  assert.equal(redirect, "/wunsch");
});

function guestTab(BroadcastChannel, dataset = { event: "abc" }) {
  const button = {};
  const form = { title: "Entwurf", querySelector: () => button };
  const mine = { dataset, querySelector: () => ({ replaceChildren() {} }) };
  const tab = browser(submissionScript, {
    BroadcastChannel, elements: { form, "#mine": mine, "#pause": {}, "#limit": { dataset: { wait: "0" } } }
  });
  return { ...tab, button, form };
}

test("Zweiter Erstaufruf wechselt den Gaststream ohne Kennung oder Entwurf zu übertragen", () => {
  const channels = [];
  const sent = [];
  class Channel {
    constructor(name) { assert.equal(name, "mwp-guest"); channels.push(this); }
    postMessage(data) {
      sent.push(data);
      for (const other of channels) if (other !== this) other.onmessage({ data });
    }
  }
  const first = guestTab(Channel, { event: "abc", newGuest: "" });
  const old = first.sources[0];
  old.send('{"eventId":"abc","paused":false}');
  const second = guestTab(Channel, { event: "abc", newGuest: "" });
  assert.equal(old.readyState, 2);
  assert.equal(first.sources.length, 2);
  assert.equal(second.sources.length, 1);
  assert.equal(first.document.querySelector("#mine").hidden, true);
  assert.equal(first.button.disabled, true);
  first.sources[1].send('{"eventId":"abc","paused":false,"restriction":{"full":true}}');
  old.onmessage({ data: '{"eventId":"abc","paused":false}' });
  assert.equal(first.button.disabled, true);
  assert.equal(first.form.title, "Entwurf");
  guestTab(Channel);
  assert.deepEqual(sent, ["refresh", "refresh"]);
  assert.equal(first.sources.length, 2);
});

test("Tab-Rückkehr ohne Kanal ersetzt auch eine wartende Wiederverbindung", () => {
  const tab = guestTab(class { constructor() { throw new Error("nicht verfügbar"); } });
  tab.document.visibilityState = "hidden";
  tab.document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(tab.sources.length, 1);
  tab.sources[0].close();
  tab.sources[0].onerror();
  tab.document.visibilityState = "visible";
  tab.document.dispatchEvent(new Event("visibilitychange"));
  assert.equal(tab.timeouts.size, 0);
  assert.equal(tab.sources.length, 2);
  tab.window.dispatchEvent(Object.assign(new Event("pageshow"), { persisted: true }));
  assert.equal(tab.sources[1].readyState, 2);
  assert.equal(tab.sources.length, 3);
  assert.equal(tab.form.title, "Entwurf");
});

test("DJ-Aktion merkt die Ansicht einmalig im selben Tab und nur für denselben Abend", () => {
  const storage = new Map();
  const sessionStorage = {
    getItem: key => storage.get(key), removeItem: key => storage.delete(key),
    setItem: (key, value) => storage.set(key, value)
  };
  function load(value) {
    const details = [{ open: false }, { open: false }];
    let submit;
    const target = {
      querySelector: () => ({ value }), querySelectorAll: () => details,
      addEventListener(name, fn) { assert.equal(name, "submit"); submit = fn; }
    };
    const b = browser(liveScript, {
      elements: { "#wishes": target }, sessionStorage,
      scrollTo(x, y) { target.position = y; }
    });
    function act() {
      b.window.scrollY = 940;
      details[1].open = true;
      submit({ target: { ...target, closest: () => true } });
    }
    return { target, details, act };
  }
  load("abend").act();
  const resumed = load("abend");
  assert.equal(resumed.target.position, 940);
  assert.deepEqual(resumed.details.map(d => d.open), [false, true]);
  assert.equal(storage.size, 0);
  resumed.act();
  const next = load("anderer");
  assert.equal(next.target.position, undefined);
  assert.equal(next.details[1].open, false);
  assert.equal(storage.size, 0);
  sessionStorage.setItem = () => { throw new Error("gesperrt"); };
  assert.doesNotThrow(() => next.act());
});

test("Authentifizierte DJ-Liste beendet Wiederverbindung nach 401 und wechselt zur Anmeldung", async () => {
  let redirect;
  const b = browser(liveScript, {
    fetch: async () => new Response("", { status: 401 }),
    replace: url => { redirect = url; }
  });
  // Separate protected page uses a DOM marker rather than changing the regular local workflow.
  const protectedTarget = { ...b.target, dataset: { authenticated: "true" } };
  const secured = browser(liveScript, {
    elements: { "#wishes": protectedTarget },
    fetch: async () => new Response("", { status: 401 }),
    replace: url => { redirect = url; }
  });
  await secured.sources[0].send("changed");
  assert.equal(redirect, "/login");
  assert.equal(secured.sources[0].readyState, 2);
  assert.equal(protectedTarget.innerHTML, "");
  assert.equal(secured.timeouts.size, 0);
  secured.reconnect.onclick();
  assert.equal(secured.sources.length, 1);
});

test("Authentifizierte DJ-Liste bündelt 200 Live-Signale ohne parallele Abrufe und holt neuesten Stand nach",async()=>{
  const delayed=Promise.withResolvers();let calls=0;
  const base=browser(liveScript);
  const target={...base.target,dataset:{authenticated:"true"}};
  const b=browser(liveScript,{elements:{"#wishes":target},fetch:async()=>{
    calls++;return calls===1?{ok:true,text:()=>delayed.promise}:new Response("Neuester Stand");
  }});
  const first=b.sources[0].send("ready");await Promise.resolve();
  for(let i=0;i<200;i++)await b.sources[0].send("changed");
  assert.equal(calls,1);
  delayed.resolve("Zwischenstand");await first;
  assert.equal(target.innerHTML,"Zwischenstand");assert.equal([...b.timeouts.values()][0],500);
  await b.tick();assert.equal(calls,2);assert.equal(target.innerHTML,"Neuester Stand");
  await b.tick();assert.equal(b.timeouts.size,0);
});
test("Authentifizierte DJ-Liste respektiert Retry-After und bündelt Änderungen auch während Überlast",async()=>{
  let calls=0;
  const base=browser(liveScript),target={...base.target,dataset:{authenticated:"true"}};
  const b=browser(liveScript,{elements:{"#wishes":target},fetch:async()=>{
    calls++;return calls===1?new Response("",{status:429,headers:{"Retry-After":"3"}}):new Response("Wieder aktuell");
  }});
  await b.sources[0].send("changed");
  assert.equal(b.warning.hidden,false);assert.equal([...b.timeouts.values()][0],3000);
  for(let i=0;i<20;i++)await b.sources[0].send("changed");
  assert.equal(calls,1);await b.tick();assert.equal(calls,2);
  assert.equal(target.innerHTML,"Wieder aktuell");assert.equal(b.warning.hidden,true);
  await b.tick();assert.equal(b.timeouts.size,0);
});
test("R04/R05: live warning remains until valid guest frame and returns for invalid frame",()=>{
 const b=browser(submissionScript);
 assert.equal(b.connection.hidden,false);
 b.sources[0].send('{"eventId":"","paused":"false"}');
 assert.equal(b.connection.hidden,false);
 b.tick();const next=b.sources[1];next.send('{"eventId":"","paused":false}');
 assert.equal(b.connection.hidden,true);
 next.send('not JSON');assert.equal(b.connection.hidden,false);
});
