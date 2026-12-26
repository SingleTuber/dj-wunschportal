import { liveScript } from "./live.mjs";
import { bounds, parseLimits, type Limits } from "../../shared/limits.mjs";
import { guestCode, guestCodePage } from "./guest-code.mjs";
import { createCoreClient } from "../../shared/core-client.mjs";
import { csrfField, logoutForm, type AdminRoute } from "./auth-route.mjs";
import { escapeHtml, page } from "../../shared/page.mjs";
import { HttpError, MutationNotApplied, MutationOutcomeUnknown, readForm, redirect, reply } from "../../shared/portal-http.mjs";


interface Song { id: number; title: string; artist: string; status: string }
interface DjList { event: { id: string; name: string }; paused: boolean; limits: Limits; open: Song[]; played: Song[]; rejected: Song[]; totals?:Record<"open"|"played"|"rejected",number>; next?:Partial<Record<"open"|"played"|"rejected",number>> }

function eventField(id: string) {
  return `<input type="hidden" name="eventId" value="${escapeHtml(id)}">`;
}

function items(songs: Song[], eventId?: string, csrf?: string) {
  return songs.map(song => {
    const reserved = song.status === "reserved";
    const action = (route: string, label: string) => eventId ? `<form method="post" action="/wuensche/${song.id}/${route}">
      ${eventField(eventId)}${csrfField(csrf)}<button class="quiet ${route}">${label}</button></form>` : "";
    return `<li><div><strong>${escapeHtml(song.title)}</strong>${escapeHtml(song.artist)}
      ${reserved ? '<b class="reserved">Vorgemerkt</b>' : ""}</div>
      ${eventId ? `<div class="actions">
        ${reserved ? "" : action("vormerken", "Vormerken")}
        ${action("gespielt", "Gespielt")}
        ${action("ablehnen", "Ablehnen")}</div>` : ""}</li>`;
  }).join("");
}

function more(list:DjList,group:"open"|"played"|"rejected") {
  const count=list.totals?.[group]??list[group].length,cursor=list.next?.[group];
  return cursor?`<p>${list[group].length} von ${count} angezeigt. <a href="/verlauf/${list.event.id}/${group}/${cursor}">Weitere Wünsche</a></p>`:"";
}
function panel(list: DjList | null, csrf?: string) {
  if (!list) return `<h1>Veranstaltung starten</h1>
    <p>Mit dem Start öffnest du die Wunschannahme für alle Gäste.</p>
    <form method="post" action="/veranstaltung/starten">
      ${csrfField(csrf)}
      <label for="name">Name der Veranstaltung</label>
      <input id="name" name="name" required maxlength="100" autocomplete="off">
      <button class="submit">Veranstaltung starten</button>
    </form>`;
  const { id, name } = list.event;
  return `<p>${escapeHtml(name)}</p><h1>Musikwünsche</h1>
    <div class="row intake">
      <strong role="status">${list.paused ? "Wunschannahme pausiert" : "Wunschannahme offen"}</strong>
      <form method="post" action="/annahme/${list.paused ? "oeffnen" : "pausieren"}">
        ${eventField(id)}${csrfField(csrf)}
        <button class="${list.paused ? "" : "quiet"}">${list.paused ? "Wieder öffnen" : "Pausieren"}</button>
      </form>
    </div>
    <p><a href="/limits">Wunschlimits</a> · Max. ${list.limits.maxOpen} offen je Browserprofil · ${list.limits.cooldownSeconds} s Abstand</p>
    <div class="row"><h2>Offen (${list.totals?.open??list.open.length})</h2><a href="/">Aktualisieren</a></div>
    ${list.open.length ? "<ul>" + items(list.open, id, csrf) + "</ul>" : "<p>Aktuell sind keine Wünsche offen.</p>"}
    ${more(list,"open")}
    <details><summary>Gespielt (${list.totals?.played??list.played.length})</summary><ul>${items(list.played)}</ul>${more(list,"played")}</details>
    <details><summary>Abgelehnt (${list.totals?.rejected??list.rejected.length})</summary><ul>${items(list.rejected)}</ul>${more(list,"rejected")}</details>
    <a class="end-link" href="/veranstaltung/${id}/beenden">Veranstaltung beenden</a>`;
}

function limitSettings({ event, limits }: DjList, proposal?: Limits, csrf?: string) {
  const values = proposal ?? limits;
  return page("Wunschlimits", `<section><h1>Wunschlimits</h1>
    <strong>${escapeHtml(event.name)}</strong>
    <p>Änderungen gelten sofort für diese Veranstaltung. Bereits eingegangene Wünsche bleiben erhalten.</p>
    ${proposal ? `<p class="pause" role="alert">Die Wunschlimits wurden inzwischen geändert. Deine Änderung wurde nicht gespeichert.
      Aktuell gelten maximal ${limits.maxOpen} offene Wünsche, ${limits.cooldownSeconds} s Mindestabstand.
      Prüfe die vorgeschlagenen Werte vor dem Speichern.</p>` : ""}
    <form method="post" action="/limits">
      ${eventField(event.id)}${csrfField(csrf)}
      <input type="hidden" name="expectedMaxOpen" value="${limits.maxOpen}">
      <input type="hidden" name="expectedCooldownSeconds" value="${limits.cooldownSeconds}">
      <label for="maxOpen">Offene Wünsche je Browserprofil</label>
      <input id="maxOpen" name="maxOpen" type="number" required min="${bounds.maxOpen.min}" max="${bounds.maxOpen.max}" value="${values.maxOpen}">
      <p>Eingegangene und vorgemerkte Wünsche zählen als offen. Mehrere Tabs desselben Browserprofils teilen sich das Limit.</p>
      <label for="cooldownSeconds">Mindestabstand in Sekunden</label>
      <input id="cooldownSeconds" name="cooldownSeconds" type="number" required min="${bounds.cooldownSeconds.min}" max="${bounds.cooldownSeconds.max}" value="${values.cooldownSeconds}">
      <p>Ab dem letzten gesendeten Wunsch. Mit 0 entfällt der Mindestabstand.</p>
      <div class="row"><a href="/">Abbrechen</a><button>${proposal ? "Werte bestätigen und speichern" : "Speichern"}</button></div>
    </form></section>`);
}

function confirmation(list: DjList, csrf?: string) {
  return page("Veranstaltung beenden", `<section><h1>Veranstaltung beenden?</h1>
    <strong>${escapeHtml(list.event.name)}</strong>
    <p>Offen (${list.totals?.open??list.open.length}) · Gespielt (${list.totals?.played??list.played.length}) · Abgelehnt (${list.totals?.rejected??list.rejected.length})</p>
    <p>Alle Wünsche dieser Veranstaltung, auch neu eingehende, und ihre Statusangaben werden endgültig gelöscht.
    Der gemeinsame QR-Code bleibt für die nächste Veranstaltung gültig.</p>
    <form class="row" method="post" action="/veranstaltung/beenden">
      ${eventField(list.event.id)}${csrfField(csrf)}
      <a href="/">Abbrechen</a>
      <button class="danger" name="confirm" value="yes">Beenden und Wünsche löschen</button>
    </form></section>`);
}

export function createAdminPortal({ callCore, relayEvents }: Pick<ReturnType<typeof createCoreClient>, "callCore" | "relayEvents">): AdminRoute {
  async function loadList(): Promise<DjList | null> {
    return JSON.parse(await callCore("/requests"));
  }
  return async (req, res, auth) => {
  const csrf = auth?.session.csrf;
  const history=/^\/verlauf\/([a-f0-9-]{36})\/(open|played|rejected)\/([1-9]\d{0,15})$/.exec(req.url??"");
  if(req.method==="GET"&&history){
    const [,id,group,cursor]=history;
    if(!Number.isSafeInteger(Number(cursor)))throw new HttpError(404,"Nicht gefunden.");
    const list:{event:{id:string;name:string};songs:Song[];total:number;next?:number}=JSON.parse(await callCore("/requests/page/"+id+"/"+group+"/"+cursor));
    if(list.event.id!==id)throw new HttpError(412,"Diese Veranstaltung ist nicht mehr aktiv.");
    const next=list.next?`<p><a href="/verlauf/${id}/${group}/${list.next}">Weitere Wünsche</a></p>`:"";
    return reply(res,200,page("Wunschübersicht",`<section><h1>${group==="open"?"Offen":group==="played"?"Gespielt":"Abgelehnt"}</h1>
      <p>${escapeHtml(list.event.name)} · Stand beim Abruf, ${list.total} insgesamt.</p><ul>${items(list.songs,group==="open"?id:undefined,csrf)}</ul>
      ${next}<p><a href="/">Zur Live-Liste und Veranstaltungssteuerung</a></p></section>`),"text/html");
  }
  if (req.method === "GET" && req.url === "/limits") {
    const list = await loadList();
    if (!list) return redirect(res, "/");
    return reply(res, 200, limitSettings(list, undefined, csrf), "text/html");
  }
  if (req.method === "GET" && req.url === "/qr") {
    return reply(res, 200, guestCodePage(), "text/html");
  }
  if (req.method === "GET" && req.url === "/gastlink.svg") {
    res.setHeader("Content-Disposition", 'attachment; filename="Musikwunsch.svg"');
    return reply(res, 200, guestCode().svg, "image/svg+xml");
  }
  if (req.method === "GET" && (req.url === "/" || req.url === "/liste")) {
    const html = panel(await loadList(), csrf);
    return reply(res, 200, req.url === "/liste" ? html :
      page("DJ-Liste", '<nav><a href="/qr">QR-Code für Gäste</a>' + logoutForm(csrf) + '</nav><p id="list-warning" role="status" class="pause">Liste wird aktualisiert. Der angezeigte Stand kann veraltet sein.</p><section id="wishes"' + (csrf ? ' data-authenticated="true"' : "") + '>' + html + '</section>', "/liste.js"), "text/html");
  }
  if (req.method === "GET" && req.url === "/liste.js") return reply(res, 200, liveScript, "text/javascript");
  if (req.method === "GET" && req.url === "/ereignisse") return relayEvents(res);
  const end = /^\/veranstaltung\/([a-f0-9-]+)\/beenden$/.exec(req.url ?? "");
  if (req.method === "GET" && end) {
    const list = await loadList();
    if (!list || list.event.id !== end[1]) return redirect(res, "/");
    return reply(res, 200, confirmation(list, csrf), "text/html");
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
      const form = auth?.form ?? await readForm(req);
      try {
        await callCore(path, "POST", form);
        return redirect(res, "/");
      } catch (error) {
        if (!(error instanceof HttpError) || (error.status >= 500 && !(error instanceof MutationNotApplied))) {
          const uncertain = new MutationOutcomeUnknown();
          return reply(res,503,page("Änderung nicht bestätigt",`<section><p role="alert">${escapeHtml(uncertain.message)}</p><a href="/">Aktuellen DJ-Stand prüfen</a></section>`),"text/html");
        }
        if(error instanceof MutationNotApplied)res.setHeader("Retry-After","1");
        if(error.status===429&&error.retryAfter!==undefined)res.setHeader("Retry-After",String(error.retryAfter));
        if (error.status === 409 && path === "/submissions/limits") {
          const list = await loadList();
          if (!list || list.event.id !== form.get("eventId")) {
            throw new HttpError(412, "Diese Veranstaltung ist nicht mehr aktiv.");
          }
          const before = parseLimits(form, "expected");
          const input = parseLimits(form);
          if (before && input) {
            // Keep newer values for all fields this tab did not edit.
            const proposal = {
              maxOpen: input.maxOpen === before.maxOpen ? list.limits.maxOpen : input.maxOpen,
              cooldownSeconds: input.cooldownSeconds === before.cooldownSeconds
                ? list.limits.cooldownSeconds : input.cooldownSeconds
            };
            return reply(res, 409, limitSettings(list, proposal, csrf), "text/html");
          }
        }
        return reply(res, error.status, page("DJ-Liste", `<section>
          <p role="alert">${escapeHtml(error.message)}</p><a href="/">Zur DJ-Ansicht</a></section>`), "text/html");
      }
    }
  }
  reply(res, 404, "Nicht gefunden.");
  };
}
