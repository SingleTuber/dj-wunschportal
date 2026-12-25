import { connectionScript } from "../../shared/live.mjs";
import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Restriction } from "../../shared/limits.mjs";
import { escapeHtml } from "../../shared/page.mjs";
import { HttpError } from "../../shared/portal-http.mjs";
import { headerValues } from "../../shared/request-guard.mjs";
import type { Mode } from "../../shared/runtime-config.mjs";
import { isEventId, type GuestOwner } from "../../shared/guest-identity.mjs";

const messages = {
  received: ["Eingegangen", "Dein Musikwunsch ist beim DJ angekommen."],
  reserved: ["Vorgemerkt", "Der DJ hat deinen Musikwunsch vorgemerkt."],
  played: ["Gespielt", "Dein Musikwunsch wurde gespielt."],
  rejected: ["Abgelehnt", "Dein Musikwunsch kann heute leider nicht berücksichtigt werden."]
};

interface Wish { title: string; artist: string; status: keyof typeof messages }
export interface Intake { eventId: string; paused: boolean; restriction?: Restriction; wishes?: Wish[] }

const cookiePolicy = {
  local: {name:"mwp_guest", attributes:"Path=/wunsch; HttpOnly; SameSite=Lax"},
  production: {name:"__Host-mwp_guest", attributes:"Path=/; Secure; HttpOnly; SameSite=Lax"}
} as const;
type GuestIdentity = GuestOwner & Readonly<{ value: string }>;

function identity(value: string): GuestIdentity | undefined {
  const match = /^([a-f0-9-]{36})\.([A-Za-z0-9_-]{43})$/.exec(value);
  if (!match || !isEventId(match[1])) return undefined;
  const nonce = Buffer.from(match[2], "base64url");
  if (nonce.length !== 32 || nonce.toString("base64url") !== match[2]) return undefined;
  return Object.freeze({ value, eventId:match[1], hash:createHash("sha256").update(value, "ascii").digest("hex") });
}
export function readGuest(req: IncomingMessage, mode: Mode): GuestIdentity | undefined {
  const {name} = cookiePolicy[mode];
  const values: string[] = [];
  for (const header of headerValues(req.rawHeaders, "cookie")) {
    for (const part of header.split(";")) {
      const field = part.trim(), eq = field.indexOf("=");
      if ((eq < 0 ? field : field.slice(0, eq).trim()) === name) {
        values.push(eq >= 0 && field.slice(0, eq) === name ? field.slice(eq + 1) : "");
      }
    }
  }
  if (!values.length) return undefined;
  const parsed = values.length === 1 ? identity(values[0]) : undefined;
  if (!parsed) throw new HttpError(400, "Ungültige Gastkennung. Bitte öffne die Gastseite erneut.");
  return parsed;
}

export function forEvent(guest: GuestIdentity | undefined, eventId: string): GuestIdentity {
  if (!isEventId(eventId)) throw new HttpError(503, "Veranstaltung gerade nicht verfügbar.");
  if (guest?.eventId === eventId) return guest;
  return identity(eventId + "." + randomBytes(32).toString("base64url"))!;
}

// Only called with the current event from the core or after a successful submission.
// Use mode only, never HTTP transport or forwarding headers, to select cookie security.
export function setGuest(res: ServerResponse, mode: Mode, guest?: GuestIdentity) {
  const policy = cookiePolicy[mode];
  if (guest && !identity(guest.value)) throw new HttpError(503, "Gastkennung gerade nicht verfügbar.");
  res.setHeader("Set-Cookie", policy.name + "=" + (guest?.value ?? "") + "; " + policy.attributes +
    "; Max-Age=" + (guest ? 86400 : 0));
}

export function personal({ eventId, wishes = [] }: Intake, primary = false, newGuest = false) {
  const items = wishes.map(({ title, artist, status }) => {
    const [label, text] = messages[status];
    return `<li><div><strong>${escapeHtml(title)} · ${escapeHtml(artist)}</strong>
      <b class="${status}">${label}</b> <span>${text}</span></div></li>`;
  }).join("");
  return `<section id="mine" data-event="${escapeHtml(eventId)}"${newGuest ? " data-new-guest" : ""}${items ? "" : " hidden"}>
    ${primary ? "<h1>Deine Musikwünsche</h1>" : "<h2>Deine Musikwünsche</h2>"}<ul aria-live="polite" aria-relevant="additions text">${items}</ul>
    <a href="/wunsch">Aktualisieren</a></section>`;
}

const fullMessage = "Du hast das Limit für offene Wünsche erreicht. Vorgemerkte Wünsche zählen mit. Du kannst wieder senden, sobald du unter dem Limit bist und die Wartezeit abgelaufen ist.";
const waitMessage = "Du kannst deinen nächsten Wunsch in ";

export function limitNotice({ restriction, paused }: Intake) {
  const wait = restriction && "waitSeconds" in restriction ? restriction.waitSeconds : 0;
  const text = wait ? waitMessage + wait + " s senden." : restriction ? fullMessage : "";
  return `<p id="limit" class="pause" data-wait="${wait}"${!text || paused ? " hidden" : ""}>${text}</p>
    ${restriction ? '<noscript><a href="/wunsch">Erneut prüfen</a></noscript>' : ""}`;
}

export const submissionScript = `${connectionScript}
const messages = ${JSON.stringify(messages)};
const form = document.querySelector("form");
const mine = document.querySelector("#mine");
const currentId = mine?.dataset.event ?? "";
const notice = document.querySelector("#pause");
const limit = document.querySelector("#limit");
let timer;
function updateForm(paused, restriction) {
  if (!form) return;
  clearTimeout(timer);
  notice.hidden = !paused;
  if (!paused) form.hidden = false;
  const button = form.querySelector("button");
  const until = performance.now() + (restriction?.waitSeconds ?? 0) * 1000;
  function refresh() {
    const seconds = Math.ceil((until - performance.now()) / 1000);
    const full = restriction?.full;
    button.disabled = paused || !!full || seconds > 0;
    limit.hidden = paused || !button.disabled;
    if (limit.hidden) return;
    if (full) {
      limit.textContent = ${JSON.stringify(fullMessage)};
      return;
    }
    limit.textContent = ${JSON.stringify(waitMessage)} + seconds + " s senden.";
    timer = setTimeout(refresh, 1000);
  }
  refresh();
}
if (form && Number(limit.dataset.wait)) updateForm(!notice.hidden, { waitSeconds: Number(limit.dataset.wait) });
let previous;
const reconnectGuest = follow("/wunsch/aktuell", (event, events) => {
  const { eventId, paused, restriction, wishes = [] } = JSON.parse(event.data);
  if (eventId !== currentId) {
    reconnectGuest.stop();
    clearTimeout(timer);
    mine?.remove();
    location.replace("/wunsch");
    return;
  }
  updateForm(paused, restriction);
  if (!mine) return;
  const snapshot = JSON.stringify(wishes);
  if (snapshot === previous) return;
  previous = snapshot;
  const items = wishes.map(({ title, artist, status }) => {
    const [label, text] = messages[status];
    const item = document.createElement("li");
    const song = document.createElement("div");
    const name = document.createElement("strong");
    name.textContent = title + " · " + artist;
    const badge = document.createElement("b");
    badge.className = status;
    badge.textContent = label;
    const description = document.createElement("span");
    description.textContent = text;
    song.append(name, badge, " ", description);
    item.append(song);
    return item;
  });
  mine.querySelector("ul").replaceChildren(...items);
  mine.hidden = !items.length;
});

// A second first visit can replace the HttpOnly cookie after our stream opened.
// Never share identifiers or wishes. The server reads the current cookie on connect.
if (mine) {
  function resyncPersonal() {
    // A cookie may have changed in another tab. Hide and discard the old private view
    // before reconnecting, even if the request fails; never touch the unsent draft.
    mine.hidden = true;
    mine.querySelector("ul").replaceChildren();
    previous = undefined;
    clearTimeout(timer);
    if (form) form.querySelector("button").disabled = true;
    reconnectGuest();
  }
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") resyncPersonal();
  });
  window.addEventListener("pageshow", event => {
    if (event.persisted) resyncPersonal();
  });
  try {
    const channel = new BroadcastChannel("mwp-guest");
    channel.onmessage = event => {
      if (event.data === "refresh") resyncPersonal();
    };
    if (mine.dataset.newGuest !== undefined) channel.postMessage("refresh");
  } catch {
    // Browsers without cross-tab messaging can still resync on return.
    window.addEventListener("focus", resyncPersonal);
  }
}`;
