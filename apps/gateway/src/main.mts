import { startHealthServer } from "../../shared/health-server.mjs";
import { callCore } from "../../shared/core-client.mjs";
import { escapeHtml, page } from "../../shared/page.mjs";
import { checkLocalRequest, HttpError, readForm, redirect, reply, songFields } from "../../shared/portal-http.mjs";

function guest(form = new URLSearchParams(), error = "") {
  const value = (key: string) => escapeHtml((form.get(key) ?? "").slice(0, 200));
  return page("Musikwunsch", `<section><p>Tisch 1</p><h1>Dein Musikwunsch</h1>
    <form method="post" action="/tisch/1">
    ${error ? '<p class="error" role="alert">' + escapeHtml(error) + '</p>' : ''}
    <label for="title">Titel</label><input id="title" name="title" required maxlength="200" value="${value("title")}">
    <label for="artist">Interpret</label><input id="artist" name="artist" required maxlength="200" value="${value("artist")}">
    <button class="submit">Wunsch senden</button></form></section>`);
}

startHealthServer("gateway", process.env.MWP_GATEWAY_PORT ?? "3100", async (req, res) => {
  checkLocalRequest(req);
  if (req.method === "GET" && req.url === "/tisch/1") return reply(res, 200, guest(), "text/html");
  if (req.method === "POST" && req.url === "/tisch/1") {
    const form = await readForm(req);
    try {
      const fields = songFields(form);
      await callCore("/tables/1/requests", "POST", new URLSearchParams(fields));
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      return reply(res, error.status, guest(form, error.message), "text/html");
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
