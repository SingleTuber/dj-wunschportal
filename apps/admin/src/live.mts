import { connectionScript } from "../../shared/live.mjs";

export const liveScript = `${connectionScript}
const target = document.querySelector("#wishes");
const warning = document.querySelector("#list-warning");
let revision = 0;
let retry;
let delay = 1000;
let ended = false;
let protectedActive = false, protectedPending = false, cooldown;
const authenticated = target.dataset?.authenticated === "true";

// Keep native form submission and redirects. Remember only the view in this tab.
const viewKey = "mwp-dj-view";
function expanded() {
  return Array.from(target.querySelectorAll("details"), item => item.open);
}
function restoreDetails(opened) {
  target.querySelectorAll("details").forEach((item, index) => item.open = opened[index] === true);
}
function restoreView() {
  try {
    const raw = sessionStorage.getItem(viewKey);
    if (!raw) return;
    sessionStorage.removeItem(viewKey);
    const view = JSON.parse(raw);
    if (!view?.eventId || view.eventId !== target.querySelector('[name="eventId"]')?.value ||
        !(Date.now() < view.expires) || !Array.isArray(view.opened) || !Number.isFinite(view.y)) return;
    restoreDetails(view.opened);
    window.scrollTo(0, view.y);
  } catch {
    // Storage may be disabled. All actions still work as regular forms.
  }
}
restoreView();
target.addEventListener("submit", event => {
  const form = event.target;
  if (event.defaultPrevented || !form.closest(".actions")) return;
  try {
    sessionStorage.setItem(viewKey, JSON.stringify({
      eventId: form.querySelector('[name="eventId"]').value,
      expires: Date.now() + 30000, opened: expanded(), y: window.scrollY
    }));
  } catch {
    // Saving the view must never prevent an action.
  }
});

async function refreshList() {
  if (ended) return;
  clearTimeout(retry);
  retry = undefined;
  let retryAfter = 0;
  const current = ++revision;
  try {
    const response = await fetch("/liste", { signal: AbortSignal.timeout(10000) });
    if (current !== revision || ended) return;
    if (authenticated && response.status === 401) {
      ended = true;
      clearTimeout(retry);
      reconnect.stop();
      target.replaceChildren();
      location.replace("/login");
      return;
    }
    if (!response.ok) {
      if(authenticated && response.status===429){
        const value=response.headers?.get("Retry-After");
        if(typeof value==="string"&&/^[1-9]\\d{0,3}$/.test(value))retryAfter=Number(value)*1000;
      }
      throw new Error("Liste nicht verfügbar");
    }
    const html = await response.text();
    if (current !== revision) return;
    if (!html.trim()) throw new Error("Leere Liste");
    const template = document.createElement("template");
    template.innerHTML = html;
    warning.hidden = true;
    // Do not hide connection warning when a fetch fails or the stream was lost.
    if(streamHealthy)document.querySelector("#connection").hidden=true;
    delay = 1000;
    if (template.innerHTML === target.innerHTML) return;
    if (target.querySelector("#name") && template.content.querySelector("#name")) return;
    const previousId = target.querySelector('[name="eventId"]')?.value;
    const sameEvent = previousId && previousId === template.content.querySelector('[name="eventId"]')?.value;
    const opened = expanded();
    const focused = document.activeElement?.closest("form")?.getAttribute("action");
    target.replaceChildren(template.content);
    if (sameEvent) restoreDetails(opened);
    if (sameEvent && focused) Array.from(target.querySelectorAll("form"))
      .find(form => form.getAttribute("action") === focused)?.querySelector("button")?.focus();
  } catch {
    if (current !== revision) return;
    warning.hidden = false;
    retry = setTimeout(()=>{retry=undefined;return authenticated?requestRefresh():refreshList();},Math.max(delay,retryAfter));
    delay = Math.min(delay * 2, 15000);
  }
}

// An authenticated DJ tab issues one GET at a time and at most two per second
// after successful completion. A burst only marks the view dirty; the trailing
// refresh always retrieves the newest state. An error retains the retry timer.
async function flushProtected(){
  if(ended)return;
  protectedPending=false;
  protectedActive=true;
  try { await refreshList(); }
  finally {
    protectedActive=false;
    if(!ended&&retry===undefined){
      cooldown=setTimeout(()=>{
        cooldown=undefined;
        if(protectedPending)return flushProtected();
      },500);
    }
  }
}
function requestRefresh(){
  if(!authenticated)return refreshList();
  if(ended)return;
  protectedPending=true;
  if(protectedActive||cooldown!==undefined||retry!==undefined)return;
  return flushProtected();
}
let streamHealthy=false;
const reconnect = follow("/ereignisse", event=>{
  if(event.data!=="ready"&&event.data!=="changed")throw new Error("Ungültiges Live-Signal");
  streamHealthy=true;
  return requestRefresh();
},()=>{streamHealthy=false;revision++;warning.hidden=false;});`;
