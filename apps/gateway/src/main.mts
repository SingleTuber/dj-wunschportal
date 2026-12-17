import { startHealthServer } from "../../shared/health-server.mjs";
import { callCore, relayEvents } from "../../shared/core-client.mjs";
import { escapeHtml, page } from "../../shared/page.mjs";
import { checkLocalRequest, HttpError, readForm, redirect, reply, songFields } from "../../shared/portal-http.mjs";

const submissionScript = `
const form = document.querySelector("form");
const notice = document.querySelector("#pause");
const events = new EventSource("/annahme/status");
events.onmessage = event => {
  const paused = event.data !== "open";
  notice.hidden = !paused;
  form.querySelector("button").disabled = paused;
  if (!paused) form.hidden = false;
};`;

function guest(paused: boolean, form = new URLSearchParams(), error = "") {
  const value = (key: string) => escapeHtml((form.get(key) ?? "").slice(0, 200));
  const hasDraft = form.has("title") || form.has("artist");
  return page("Musikwunsch", `<section><p>Tisch 1</p><h1>Dein Musikwunsch</h1>
    <div role="status" id="pause"${paused ? "" : " hidden"}>
      <p class="pause">Der DJ nimmt gerade keine neuen Wünsche an.</p>
      <noscript><a href="/tisch/1">Erneut prüfen</a></noscript>
    </div>
    <form method="post" action="/tisch/1"${paused && !hasDraft ? " hidden" : ""}>
    ${error ? '<p class="error" role="alert">' + escapeHtml(error) + '</p>' : ''}
    <label for="title">Titel</label><input id="title" name="title" required maxlength="200" value="${value("title")}">
    <label for="artist">Interpret</label><input id="artist" name="artist" required maxlength="200" value="${value("artist")}">
    <button class="submit"${paused ? " disabled" : ""}>Wunsch senden</button></form></section>`, "/annahme.js");
}

startHealthServer("gateway", process.env.MWP_GATEWAY_PORT ?? "3100", async (req, res) => {
  checkLocalRequest(req);
  if (req.method === "GET" && req.url === "/annahme.js") return reply(res, 200, submissionScript, "text/javascript");
  if (req.method === "GET" && req.url === "/annahme/status") return relayEvents(res, "/submissions/events");
  if (req.method === "GET" && req.url === "/tisch/1") {
    const paused = await callCore("/submissions") !== "open";
    return reply(res, 200, guest(paused), "text/html");
  }
  if (req.method === "POST" && req.url === "/tisch/1") {
    const form = await readForm(req);
    try {
      const fields = songFields(form);
      await callCore("/tables/1/requests", "POST", new URLSearchParams(fields));
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      const paused = error.status === 409;
      const message = paused ? "Dein Wunsch wurde nicht gesendet. Sende ihn nach der Pause erneut." : error.message;
      return reply(res, error.status, guest(paused, form, message), "text/html");
    }
    return redirect(res, "/tisch/1/bestaetigt");
  }
  if (req.method === "GET" && req.url === "/tisch/1/bestaetigt") {
    return reply(res, 200, page("Wunsch angekommen", `<section><p>Tisch 1</p><h1>Wunsch angekommen.</h1>
      <p>Der DJ sieht deinen Song jetzt in der Wunschliste.</p>
      <a class="action" href="/tisch/1">Weiteren Wunsch senden</a></section>`), "text/html");
  }
  reply(res, 404, "Nicht gefunden.");
});
