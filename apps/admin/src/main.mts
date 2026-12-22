import { bounds, type Limits } from "../../shared/limits.mjs";
import { guestCode, guestCodePage } from "./guest-code.mjs";
import { startHealthServer } from "../../shared/health-server.mjs";
import { callCore, relayEvents } from "../../shared/core-client.mjs";
import { escapeHtml, page } from "../../shared/page.mjs";
import { checkLocalRequest, HttpError, readForm, redirect, reply } from "../../shared/portal-http.mjs";

interface Song { id: number; title: string; artist: string; status: string }
interface DjList { event: { id: string; name: string }; paused: boolean; limits: Limits; open: Song[]; played: Song[]; rejected: Song[] }

function eventField(id: string) {
  return `<input type="hidden" name="eventId" value="${escapeHtml(id)}">`;
}

function items(songs: Song[], eventId?: string) {
  return songs.map(song => {
    const reserved = song.status === "reserved";
    const action = (route: string, label: string) => eventId ? `<form method="post" action="/wuensche/${song.id}/${route}">
      ${eventField(eventId)}<button class="quiet ${route}">${label}</button></form>` : "";
    return `<li><div><strong>${escapeHtml(song.title)}</strong>${escapeHtml(song.artist)}
      ${reserved ? '<b class="reserved">Vorgemerkt</b>' : ""}</div>
      ${eventId ? `<div class="actions">
        ${reserved ? "" : action("vormerken", "Vormerken")}
        ${action("gespielt", "Gespielt")}
        ${action("ablehnen", "Ablehnen")}</div>` : ""}</li>`;
  }).join("");
}

function panel(list: DjList | null) {
  if (!list) return `<h1>Veranstaltung starten</h1>
    <p>Mit dem Start öffnest du die Wunschannahme für alle Gäste.</p>
    <form method="post" action="/veranstaltung/starten">
      <label for="name">Name der Veranstaltung</label>
      <input id="name" name="name" required maxlength="100" autocomplete="off">
      <button class="submit">Veranstaltung starten</button>
    </form>`;
  const { id, name } = list.event;
  return `<p>${escapeHtml(name)}</p><h1>Musikwünsche</h1>
    <div class="row intake">
      <strong role="status">${list.paused ? "Wunschannahme pausiert" : "Wunschannahme offen"}</strong>
      <form method="post" action="/annahme/${list.paused ? "oeffnen" : "pausieren"}">
        ${eventField(id)}
        <button class="${list.paused ? "" : "quiet"}">${list.paused ? "Wieder öffnen" : "Pausieren"}</button>
      </form>
    </div>
    <p><a href="/limits">Wunschlimits</a> · Max. ${list.limits.maxOpen} offen pro Gast · ${list.limits.cooldownSeconds} s Abstand</p>
    <div class="row"><h2>Offen (${list.open.length})</h2><a href="/">Aktualisieren</a></div>
    ${list.open.length ? "<ul>" + items(list.open, id) + "</ul>" : "<p>Aktuell sind keine Wünsche offen.</p>"}
    <details><summary>Gespielt (${list.played.length})</summary><ul>${items(list.played)}</ul></details>
    <details><summary>Abgelehnt (${list.rejected.length})</summary><ul>${items(list.rejected)}</ul></details>
    <a class="end-link" href="/veranstaltung/${id}/beenden">Veranstaltung beenden</a>`;
}

function limitSettings({ event, limits }: DjList) {
  return page("Wunschlimits", `<section><h1>Wunschlimits</h1>
    <strong>${escapeHtml(event.name)}</strong>
    <p>Änderungen gelten sofort für diese Veranstaltung. Bereits eingegangene Wünsche bleiben erhalten.</p>
    <form method="post" action="/limits">
      ${eventField(event.id)}
      <label for="maxOpen">Offene Wünsche pro Gast</label>
      <input id="maxOpen" name="maxOpen" type="number" required min="${bounds.maxOpen.min}" max="${bounds.maxOpen.max}" value="${limits.maxOpen}">
      <p>Eingegangene und vorgemerkte Wünsche zählen als offen.</p>
      <label for="cooldownSeconds">Mindestabstand in Sekunden</label>
      <input id="cooldownSeconds" name="cooldownSeconds" type="number" required min="${bounds.cooldownSeconds.min}" max="${bounds.cooldownSeconds.max}" value="${limits.cooldownSeconds}">
      <p>Ab dem letzten gesendeten Wunsch. Mit 0 entfällt der Mindestabstand.</p>
      <div class="row"><a href="/">Abbrechen</a><button>Speichern</button></div>
    </form></section>`);
}

function confirmation(list: DjList) {
  return page("Veranstaltung beenden", `<section><h1>Veranstaltung beenden?</h1>
    <strong>${escapeHtml(list.event.name)}</strong>
    <p>Offen (${list.open.length}) · Gespielt (${list.played.length}) · Abgelehnt (${list.rejected.length})</p>
    <p>Alle Wünsche dieser Veranstaltung, auch neu eingehende, und ihre Statusangaben werden endgültig gelöscht.
    Der gemeinsame QR-Code bleibt für die nächste Veranstaltung gültig.</p>
    <form class="row" method="post" action="/veranstaltung/beenden">
      ${eventField(list.event.id)}
      <a href="/">Abbrechen</a>
      <button class="danger" name="confirm" value="yes">Beenden und Wünsche löschen</button>
    </form></section>`);
}

const liveScript = `
const target = document.querySelector("#wishes");
let revision = 0;
const events = new EventSource("/ereignisse");
events.onmessage = async () => {
  const current = ++revision;
  try {
    const response = await fetch("/liste");
    if (!response.ok || current !== revision) return;
    const template = document.createElement("template");
    template.innerHTML = await response.text();
    if (current !== revision || template.innerHTML === target.innerHTML) return;
    if (target.querySelector("#name") && template.content.querySelector("#name")) return;
    const previousId = target.querySelector('[name="eventId"]')?.value;
    const sameEvent = previousId && previousId === template.content.querySelector('[name="eventId"]')?.value;
    const opened = Array.from(target.querySelectorAll("details"), item => item.open);
    const focused = document.activeElement?.closest("form")?.getAttribute("action");
    target.replaceChildren(template.content);
    if (sameEvent) target.querySelectorAll("details").forEach((item, index) => item.open = !!opened[index]);
    if (sameEvent && focused) Array.from(target.querySelectorAll("form"))
      .find(form => form.getAttribute("action") === focused)?.querySelector("button")?.focus();
  } catch { /* The refresh link remains available. */ }
};`;

async function loadList(): Promise<DjList | null> {
  return JSON.parse(await callCore("/requests"));
}

startHealthServer("admin", process.env.MWP_ADMIN_PORT ?? "3101", async (req, res) => {
  checkLocalRequest(req);
  if (req.method === "GET" && req.url === "/limits") {
    const list = await loadList();
    if (!list) return redirect(res, "/");
    return reply(res, 200, limitSettings(list), "text/html");
  }
  if (req.method === "GET" && req.url === "/qr") {
    return reply(res, 200, guestCodePage(), "text/html");
  }
  if (req.method === "GET" && req.url === "/gastlink.svg") {
    res.setHeader("Content-Disposition", 'attachment; filename="Musikwunsch.svg"');
    return reply(res, 200, guestCode().svg, "image/svg+xml");
  }
  if (req.method === "GET" && (req.url === "/" || req.url === "/liste")) {
    const html = panel(await loadList());
    return reply(res, 200, req.url === "/liste" ? html :
      page("DJ-Liste", '<nav><a href="/qr">QR-Code für Gäste</a></nav><section id="wishes">' + html + '</section>', "/liste.js"), "text/html");
  }
  if (req.method === "GET" && req.url === "/liste.js") return reply(res, 200, liveScript, "text/javascript");
  if (req.method === "GET" && req.url === "/ereignisse") return relayEvents(res);
  const end = /^\/veranstaltung\/([a-f0-9-]+)\/beenden$/.exec(req.url ?? "");
  if (req.method === "GET" && end) {
    const list = await loadList();
    if (!list || list.event.id !== end[1]) return redirect(res, "/");
    return reply(res, 200, confirmation(list), "text/html");
  }
  if (req.method === "POST") {
    const mark = /^\/wuensche\/([1-9]\d*)\/(vormerken|gespielt|ablehnen)$/.exec(req.url ?? "");
    const routes = new Map([
      ["/veranstaltung/starten", "/event/start"],
      ["/veranstaltung/beenden", "/event/end"],
      ["/limits", "/submissions/limits"],
      ["/annahme/pausieren", "/submissions/pause"],
      ["/annahme/oeffnen", "/submissions/resume"]
    ]);
    const actions = new Map([["vormerken", "reserved"], ["gespielt", "played"], ["ablehnen", "rejected"]]);
    const path = mark ? "/requests/" + mark[1] + "/" + actions.get(mark[2]) : routes.get(req.url ?? "");
    if (path) {
      try {
        await callCore(path, "POST", await readForm(req));
        return redirect(res, "/");
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
        return reply(res, error.status, page("DJ-Liste", `<section>
          <p role="alert">${escapeHtml(error.message)}</p><a href="/">Zur DJ-Ansicht</a></section>`), "text/html");
      }
    }
  }
  reply(res, 404, "Nicht gefunden.");
});
