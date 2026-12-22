import { connectionScript } from "../../shared/live.mjs";

export const liveScript = `${connectionScript}
const target = document.querySelector("#wishes");
const warning = document.querySelector("#list-warning");
let revision = 0;
let retry;
let delay = 1000;

async function refreshList() {
  clearTimeout(retry);
  const current = ++revision;
  try {
    const response = await fetch("/liste", { signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error("Liste nicht verfügbar");
    const html = await response.text();
    if (current !== revision) return;
    if (!html.trim()) throw new Error("Leere Liste");
    const template = document.createElement("template");
    template.innerHTML = html;
    warning.hidden = true;
    delay = 1000;
    if (template.innerHTML === target.innerHTML) return;
    if (target.querySelector("#name") && template.content.querySelector("#name")) return;
    const previousId = target.querySelector('[name="eventId"]')?.value;
    const sameEvent = previousId && previousId === template.content.querySelector('[name="eventId"]')?.value;
    const opened = Array.from(target.querySelectorAll("details"), item => item.open);
    const focused = document.activeElement?.closest("form")?.getAttribute("action");
    target.replaceChildren(template.content);
    if (sameEvent) target.querySelectorAll("details").forEach((item, index) => item.open = !!opened[index]);
    if (sameEvent && focused) Array.from(target.querySelectorAll("form"))
      .find(form => form.getAttribute("action") === focused)?.querySelector("button")?.focus();
  } catch {
    if (current !== revision) return;
    warning.hidden = false;
    retry = setTimeout(refreshList, delay);
    delay = Math.min(delay * 2, 15000);
  }
}

follow("/ereignisse", refreshList);`;
