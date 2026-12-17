import { startHealthServer } from "../../shared/health-server.mjs";
import { callCore, relayEvents } from "../../shared/core-client.mjs";
import { escapeHtml, page } from "../../shared/page.mjs";
import { checkLocalRequest, redirect, reply } from "../../shared/portal-http.mjs";

interface Song { id: number; title: string; artist: string; tableId: string }
interface DjList { event: string; paused: boolean; open: Song[]; played: Song[] }

function items(songs: Song[], open: boolean) {
  return songs.map(song => {
    const table = song.tableId === "tisch-1" ? "Tisch 1" : escapeHtml(song.tableId);
    return `<li><div><strong>${escapeHtml(song.title)}</strong>${escapeHtml(song.artist)}
      <small>${table}</small></div>${open ? `<form method="post" action="/wuensche/${song.id}/gespielt">
      <button class="quiet">Als gespielt markieren</button></form>` : ""}</li>`;
  }).join("");
}

function panel(list: DjList) {
  return `<p>${escapeHtml(list.event)}</p><h1>Musikwünsche</h1>
    <div class="row intake">
      <strong role="status">${list.paused ? "Wunschannahme pausiert" : "Wunschannahme offen"}</strong>
      <form method="post" action="/annahme/${list.paused ? "oeffnen" : "pausieren"}">
        <button class="${list.paused ? "" : "quiet"}">${list.paused ? "Wieder öffnen" : "Pausieren"}</button>
      </form>
    </div>
    <div class="row"><h2>Offen (${list.open.length})</h2><a href="/">Aktualisieren</a></div>
    ${list.open.length ? "<ul>" + items(list.open, true) + "</ul>" : "<p>Aktuell sind keine Wünsche offen.</p>"}
    <details><summary>Gespielt (${list.played.length})</summary><ul>${items(list.played, false)}</ul></details>`;
}

const liveScript = `
const target = document.querySelector("#wishes");
let revision = 0;
let last = target.innerHTML;
const events = new EventSource("/ereignisse");
events.onmessage = async () => {
  const current = ++revision;
  try {
    const response = await fetch("/liste");
    if (!response.ok || current !== revision) return;
    const html = await response.text();
    if (current !== revision || html === last) return;
    const opened = target.querySelector("details").open;
    const focused = document.activeElement?.closest("form")?.getAttribute("action");
    target.innerHTML = html;
    last = html;
    target.querySelector("details").open = opened;
    if (focused) Array.from(target.querySelectorAll("form"))
      .find(form => form.getAttribute("action") === focused)?.querySelector("button")?.focus();
  } catch { /* The refresh link remains available. */ }
};`;

startHealthServer("admin", process.env.MWP_ADMIN_PORT ?? "3101", async (req, res) => {
  checkLocalRequest(req);
  if (req.method === "GET" && (req.url === "/" || req.url === "/liste")) {
    const html = panel(JSON.parse(await callCore("/requests")) as DjList);
    return reply(res, 200, req.url === "/liste" ? html :
      page("DJ-Liste", '<section id="wishes">' + html + '</section>', "/liste.js"), "text/html");
  }
  if (req.method === "GET" && req.url === "/liste.js") return reply(res, 200, liveScript, "text/javascript");
  if (req.method === "GET" && req.url === "/ereignisse") return relayEvents(res);
  if (req.method === "POST" && (req.url === "/annahme/pausieren" || req.url === "/annahme/oeffnen")) {
    await callCore(req.url === "/annahme/pausieren" ? "/submissions/pause" : "/submissions/resume", "POST");
    return redirect(res, "/");
  }
  const mark = /^\/wuensche\/([1-9]\d*)\/gespielt$/.exec(req.url ?? "");
  if (req.method === "POST" && mark) {
    await callCore("/requests/" + mark[1] + "/played", "POST");
    return redirect(res, "/");
  }
  reply(res, 404, "Nicht gefunden.");
});
