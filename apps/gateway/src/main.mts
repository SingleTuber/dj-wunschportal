import { startHealthServer } from "../../shared/health-server.mjs";
import { callCore, relayEvents } from "../../shared/core-client.mjs";
import { escapeHtml, page } from "../../shared/page.mjs";
import { checkLocalRequest, HttpError, readForm, redirect, reply, songFields } from "../../shared/portal-http.mjs";

const submissionScript = `
const form = document.querySelector("form");
const currentId = form?.querySelector('[name="eventId"]').value ?? "";
const notice = document.querySelector("#pause");
const events = new EventSource("/annahme/status");
events.onmessage = event => {
  const { eventId, paused } = JSON.parse(event.data);
  if (eventId !== currentId) {
    events.close();
    location.replace("/wunsch");
    return;
  }
  if (!form) return;
  notice.hidden = !paused;
  form.querySelector("button").disabled = paused;
  if (!paused) form.hidden = false;
};`;

interface Intake { eventId: string; paused: boolean }

function guest({ eventId, paused }: Intake, form = new URLSearchParams(), error = "") {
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
    <button class="submit"${paused ? " disabled" : ""}>Wunsch senden</button></form></section>`, "/annahme.js");
}

startHealthServer("gateway", process.env.MWP_GATEWAY_PORT ?? "3100", async (req, res) => {
  checkLocalRequest(req);
  if (req.method === "GET" && (req.url === "/" || req.url === "/tisch/1")) {
    return redirect(res, "/wunsch");
  }
  if (req.method === "GET" && req.url === "/tisch/1/bestaetigt") {
    return redirect(res, "/wunsch/bestaetigt");
  }
  if (req.method === "GET" && req.url === "/annahme.js") return reply(res, 200, submissionScript, "text/javascript");
  if (req.method === "GET" && req.url === "/annahme/status") return relayEvents(res, "/submissions/events");
  if (req.method === "GET" && req.url === "/wunsch") {
    const state: Intake = JSON.parse(await callCore("/submissions"));
    return reply(res, 200, guest(state), "text/html");
  }
  if (req.method === "POST" && (req.url === "/wunsch" || req.url === "/tisch/1")) {
    const form = await readForm(req);
    const eventId = form.get("eventId") ?? "";
    try {
      const fields = songFields(form);
      await callCore("/requests", "POST", new URLSearchParams({ ...fields, eventId }));
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      if (error.status === 412 || !eventId) {
        return reply(res, 412, page("Veranstaltung gewechselt", `<section><h1>Wunsch nicht gesendet</h1>
          <p>Das Formular gehört zu keiner aktiven Veranstaltung mehr.</p>
          <a class="action" href="/wunsch">Gastseite neu öffnen</a></section>`), "text/html");
      }
      const paused = error.status === 409;
      const message = paused ? "Dein Wunsch wurde nicht gesendet. Sende ihn nach der Pause erneut." : error.message;
      return reply(res, error.status, guest({ eventId, paused }, form, message), "text/html");
    }
    return redirect(res, "/wunsch/bestaetigt");
  }
  if (req.method === "GET" && req.url === "/wunsch/bestaetigt") {
    return reply(res, 200, page("Wunsch angekommen", `<section><h1>Wunsch angekommen.</h1>
      <p>Der DJ sieht deinen Song jetzt in der Wunschliste.</p>
      <a class="action" href="/wunsch">Weiteren Wunsch senden</a></section>`), "text/html");
  }
  reply(res, 404, "Nicht gefunden.");
});
