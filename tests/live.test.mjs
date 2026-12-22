import assert from "node:assert/strict";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { submissionScript } from "../dist/gateway/src/personal.mjs";
import { liveScript } from "../dist/admin/src/live.mjs";

// Exercise the delivered browser scripts without a network or real delays.
function browser(script, { fetch, elements = {}, replace } = {}) {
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
    innerHTML: "initial",
    querySelector: () => null, querySelectorAll: () => [],
    replaceChildren(content) { this.innerHTML = content.innerHTML; }
  };
  const warning = { hidden: true };
  const connection = { hidden: true };
  const reconnect = {};
  const nodes = { "#connection": connection, "#reconnect": reconnect, "#wishes": target, "#list-warning": warning, ...elements };
  const document = {
    querySelector: key => nodes[key] ?? null,
    createElement(tag) {
      assert.equal(tag, "template");
      return { get content() { return this; }, querySelector: () => null };
    }
  };
  runInNewContext(script, {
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
  return { target, warning, connection, reconnect, sources, timeouts, tick };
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
