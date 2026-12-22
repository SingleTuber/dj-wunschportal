import { connectionScript } from "../../shared/live.mjs";
import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Restriction } from "../../shared/limits.mjs";
import { escapeHtml } from "../../shared/page.mjs";

const messages = {
  received: ["Eingegangen", "Dein Musikwunsch ist beim DJ angekommen."],
  reserved: ["Vorgemerkt", "Der DJ hat deinen Musikwunsch vorgemerkt."],
  played: ["Gespielt", "Dein Musikwunsch wurde gespielt."],
  rejected: ["Abgelehnt", "Dein Musikwunsch kann heute leider nicht berücksichtigt werden."]
};

interface Wish { title: string; artist: string; status: keyof typeof messages }
export interface Intake { eventId: string; paused: boolean; restriction?: Restriction; wishes?: Wish[] }

const attributes = "Path=/wunsch; HttpOnly; SameSite=Lax";

function identity(value: string) {
  return { value, hash: createHash("sha256").update(value).digest("hex") };
}

export function readGuest(req: IncomingMessage) {
  const match = /(?:^|;\s*)mwp_guest=([a-f0-9-]{36}\.[A-Za-z0-9_-]{43})(?:;|$)/.exec(req.headers.cookie ?? "");
  return match ? identity(match[1]) : undefined;
}

export function forEvent(guest: ReturnType<typeof readGuest>, eventId: string) {
  if (guest?.value.startsWith(eventId + ".")) return guest;
  return identity(eventId + "." + randomBytes(32).toString("base64url"));
}

// Only called with the current event from the core or after a successful submission.
export function setGuest(res: ServerResponse, guest?: ReturnType<typeof identity>) {
  res.setHeader("Set-Cookie", "mwp_guest=" + (guest?.value ?? "") + "; " + attributes +
    "; Max-Age=" + (guest ? 86400 : 0));
}

export function personal({ eventId, wishes = [] }: Intake, primary = false) {
  const items = wishes.map(({ title, artist, status }) => {
    const [label, text] = messages[status];
    return `<li><div><strong>${escapeHtml(title)} · ${escapeHtml(artist)}</strong>
      <b class="${status}">${label}</b> <span>${text}</span></div></li>`;
  }).join("");
  return `<section id="mine" data-event="${escapeHtml(eventId)}"${items ? "" : " hidden"}>
    ${primary ? "<h1>Deine Musikwünsche</h1>" : "<h2>Deine Musikwünsche</h2>"}<ul aria-live="polite" aria-relevant="additions text">${items}</ul>
    <a href="/wunsch">Aktualisieren</a></section>`;
}

const fullMessage = "Du hast das Limit für offene Wünsche erreicht. Der Sendebutton wird wieder aktiv, sobald du einen weiteren Wunsch einreichen kannst.";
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
follow("/wunsch/aktuell", (event, events) => {
  const { eventId, paused, restriction, wishes = [] } = JSON.parse(event.data);
  if (eventId !== currentId) {
    events.close();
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
});`;
