import { startHealthServer } from "../../shared/health-server.mjs";
import { createCoreClient } from "../../shared/core-client.mjs";
import { loadWebConfig } from "../../shared/runtime-config.mjs";
import { escapeHtml, page } from "../../shared/page.mjs";
import { HttpError, readForm, redirect, reply, songFields } from "../../shared/portal-http.mjs";
import { forEvent, limitNotice, personal, readGuest, setGuest, submissionScript, type Intake } from "./personal.mjs";

const config = loadWebConfig("gateway");
const { callCore, relayEvents, ready } = createCoreClient(config);

function guest(state: Intake, form = new URLSearchParams(), error = "", newGuest = false) {
  const { eventId, paused } = state;
  if (!eventId) return page("Musikwunsch", `<section><h1>Keine aktive Veranstaltung</h1>
    <p>Hier kannst du dir Musik wünschen, sobald der DJ die Veranstaltung startet.</p>
    <a href="/wunsch">Erneut prüfen</a></section>`, "/annahme.js");
  const value = (key: string) => escapeHtml((form.get(key) ?? "").slice(0, 200));
  const hasDraft = form.has("title") || form.has("artist");
  return page("Musikwunsch", `<section><h1>Dein Musikwunsch</h1>
    <div role="status" id="pause"${paused ? "" : " hidden"}>
      <p class="pause">Der DJ nimmt gerade keine neuen Wünsche an.</p>
      <noscript><a href="/wunsch">Erneut prüfen</a></noscript>
    </div>
    <form method="post" action="/wunsch"${paused && !hasDraft ? " hidden" : ""}>
    <input type="hidden" name="eventId" value="${escapeHtml(eventId)}">
    ${error ? '<p class="error" role="alert">' + escapeHtml(error) + '</p>' : ''}
    <label for="title">Titel</label><input id="title" name="title" required maxlength="200" value="${value("title")}">
    <label for="artist">Interpret</label><input id="artist" name="artist" required maxlength="200" value="${value("artist")}">
    ${limitNotice(state)}
    <button class="submit"${paused || state.restriction ? " disabled" : ""}>Wunsch senden</button></form></section>${personal(state, false, newGuest)}`, "/annahme.js");
}

await startHealthServer(config, async (req, res) => {
  if (req.method === "GET" && (req.url === "/" || req.url === "/tisch/1")) {
    return redirect(res, "/wunsch");
  }
  if (req.method === "GET" && req.url === "/tisch/1/bestaetigt") {
    return redirect(res, "/wunsch/bestaetigt");
  }
  if (req.method === "GET" && req.url === "/annahme.js") return reply(res, 200, submissionScript, "text/javascript");
  if (req.method === "GET" && req.url === "/annahme/status") return relayEvents(res, "/submissions/events");
  const visitor = readGuest(req);
  if (req.method === "GET" && req.url === "/wunsch/aktuell") {
    return relayEvents(res, "/submissions/events", visitor?.hash);
  }
  async function load(): Promise<Intake> {
    return JSON.parse(await callCore("/submissions", "GET", undefined, visitor?.hash));
  }
  if (req.method === "GET" && (req.url === "/wunsch" || req.url === "/wunsch/bestaetigt")) {
    const state = await load();
    const identity = state.eventId ? forEvent(visitor, state.eventId) : undefined;
    const newGuest = !!identity && identity !== visitor;
    if (identity) setGuest(res, identity);
    else if (visitor) setGuest(res);
    if (req.url === "/wunsch/bestaetigt" && state.eventId) {
      return reply(res, 200, page("Deine Musikwünsche", `${personal(state, true, newGuest)}
        <section>${state.wishes?.length ? "" : "<p>Für die persönliche Anzeige sind Cookies im selben Browser erforderlich.</p>"}
        <a class="action" href="/wunsch">Weiteren Wunsch senden</a></section>`, "/annahme.js"), "text/html");
    }
    return reply(res, 200, guest(state, undefined, "", newGuest), "text/html");
  }
  if (req.method === "POST" && (req.url === "/wunsch" || req.url === "/tisch/1")) {
    const form = await readForm(req);
    const eventId = form.get("eventId") ?? "";
    try {
      const fields = songFields(form);
      if (!visitor || !visitor.value.startsWith(eventId + ".")) {
        const state = await load();
        if (!eventId || eventId !== state.eventId) throw new HttpError(412, "Veranstaltung gewechselt.");
        return reply(res, 400, page("Gastseite öffnen", `<section><h1>Wunsch nicht gesendet</h1>
          <p>Bitte erlaube Cookies und öffne das Gastformular erneut.</p>
          <a class="action" href="/wunsch">Gastformular öffnen</a></section>`), "text/html");
      }
      await callCore("/requests", "POST", new URLSearchParams({ ...fields, eventId }), visitor.hash);
      setGuest(res, visitor);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      const state = await load();
      if (error.status === 412 || !eventId || eventId !== state.eventId) {
        return reply(res, 412, page("Veranstaltung gewechselt", `<section><h1>Wunsch nicht gesendet</h1>
          <p>Das Formular gehört zu keiner aktiven Veranstaltung mehr.</p>
          <a class="action" href="/wunsch">Gastseite neu öffnen</a></section>`), "text/html");
      }
      if (error.status === 429 && state.restriction && "waitSeconds" in state.restriction) {
        res.setHeader("Retry-After", String(state.restriction.waitSeconds));
      }
      const paused = error.status === 409;
      const message = paused ? "Dein Wunsch wurde nicht gesendet. Sende ihn nach der Pause erneut." : error.message;
      return reply(res, error.status, guest(state, form, message), "text/html");
    }
    return redirect(res, "/wunsch/bestaetigt");
  }
  reply(res, 404, "Nicht gefunden.");
}, ready);
