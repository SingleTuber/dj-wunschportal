import { createCoreClient } from "../../shared/core-client.mjs";
import type { WebConfig } from "../../shared/runtime-config.mjs";
import { checkProductionRequest } from "../../shared/request-guard.mjs";
import { TrafficBudget, trafficPolicies, type TrafficLease } from "../../shared/traffic-budget.mjs";
import { isEventId } from "../../shared/guest-identity.mjs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { escapeHtml, page } from "../../shared/page.mjs";
import { HttpError, readForm, redirect, reply, songFields } from "../../shared/portal-http.mjs";
import { forEvent, limitNotice, personal, readGuest, setGuest, submissionScript, type Intake } from "./personal.mjs";


function guest(state: Intake, form = new URLSearchParams(), error = "", newGuest = false) {
  const { eventId, paused } = state;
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
    ${limitNotice(state)}
    <button class="submit"${paused || state.restriction ? " disabled" : ""}>Wunsch senden</button></form></section>${personal(state, false, newGuest)}`, "/annahme.js");
}

export function createGatewayPortal(config: WebConfig, { callCore, relayEvents }: Pick<ReturnType<typeof createCoreClient>, "callCore" | "relayEvents">) {
  if (config.service !== "gateway") throw new Error("Gateway security configuration required.");
  const budget = new TrafficBudget(trafficPolicies.gateway);
  const dispatch = async (req: IncomingMessage, res: ServerResponse, lease?: TrafficLease) => {
  const production = config.mode === "production";
  if (req.method === "GET" && (req.url === "/" || req.url === "/tisch/1")) {
    return redirect(res, "/wunsch");
  }
  if (req.method === "GET" && req.url === "/tisch/1/bestaetigt") {
    return redirect(res, "/wunsch/bestaetigt");
  }
  if (req.method === "GET" && req.url === "/annahme.js") return reply(res, 200, submissionScript, "text/javascript");
  const publicStream = req.method === "GET" && req.url === "/annahme/status";
  if (publicStream && !production) return relayEvents(res, "/submissions/events");
  const isPage = req.method === "GET" && (req.url === "/wunsch" || req.url === "/wunsch/bestaetigt");
  const isStream = req.method === "GET" && req.url === "/wunsch/aktuell";
  const isPost = req.method === "POST" && (req.url === "/wunsch" || req.url === "/tisch/1");
  if (!isPage && !isStream && !isPost && !publicStream) return reply(res, 404, "Nicht gefunden.");
  let visitor: ReturnType<typeof readGuest>;
  try { visitor = readGuest(req, config.mode); }
  catch (error) {
    // Ambiguous or malformed cookies never select another identity; clear only our own name.
    setGuest(res, config.mode);
    throw error;
  }
  if (visitor && (isStream || isPost || publicStream)) lease?.guestIdentity(visitor.hash);
  if (publicStream) return relayEvents(res, "/submissions/events");
  // Only the hash/event pair leaves the Gateway. The bearer itself is never given to IPC.
  const owner = visitor ? { hash:visitor.hash, eventId:visitor.eventId } : undefined;
  if (req.method === "GET" && req.url === "/wunsch/aktuell") {
    return relayEvents(res, "/submissions/events", owner);
  }
  async function load(): Promise<Intake> {
    const state: Intake = JSON.parse(await callCore("/submissions", "GET", undefined, owner));
    if (state.eventId !== "" && !isEventId(state.eventId)) throw new HttpError(503, "Veranstaltung gerade nicht verfügbar.");
    // Do not display personalized data associated with another event or an anonymous request.
    return visitor?.eventId === state.eventId ? state : { eventId:state.eventId, paused:state.paused };
  }
  if (req.method === "GET" && (req.url === "/wunsch" || req.url === "/wunsch/bestaetigt")) {
    const state = await load();
    const identity = state.eventId ? forEvent(visitor, state.eventId) : undefined;
    const newGuest = !!identity && identity !== visitor;
    if (identity && (!production || newGuest)) setGuest(res, config.mode, identity);
    else if (!identity && visitor) setGuest(res, config.mode);
    if (req.url === "/wunsch/bestaetigt" && state.eventId) {
      return reply(res, 200, page("Deine Musikwünsche", `${personal(state, true, newGuest)}
        <section>${state.wishes?.length ? "" : "<p>Für die persönliche Anzeige sind Cookies im selben Browser erforderlich.</p>"}
        <a class="action" href="/wunsch">Weiteren Wunsch senden</a></section>`, "/annahme.js"), "text/html");
    }
    return reply(res, 200, guest(state, undefined, "", newGuest), "text/html");
  }
  if (req.method === "POST" && (req.url === "/wunsch" || req.url === "/tisch/1")) {
    const form = await readForm(req, production);
    if (production && ([...form.keys()].some(key => !["title","artist","eventId"].includes(key)) ||
        form.getAll("eventId").length !== 1)) throw new HttpError(400, "Ungültiges Gastformular.");
    const eventId = form.get("eventId") ?? "";
    try {
      const fields = songFields(form);
      if (!visitor || visitor.eventId !== eventId) {
        const state = await load();
        if (!eventId || eventId !== state.eventId) throw new HttpError(412, "Veranstaltung gewechselt.");
        return reply(res, 400, page("Gastseite öffnen", `<section><h1>Wunsch nicht gesendet</h1>
          <p>Bitte erlaube Cookies und öffne das Gastformular erneut.</p>
          <a class="action" href="/wunsch">Gastformular öffnen</a></section>`), "text/html");
      }
      await callCore("/requests", "POST", new URLSearchParams({ ...fields, eventId }), owner);
      // Do not overwrite a newer production cookie with a delayed POST response.
      if (!production) setGuest(res, config.mode, visitor);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      const state = await load();
      if (error.status === 412 || !eventId || eventId !== state.eventId) {
        return reply(res, 412, page("Veranstaltung gewechselt", `<section><h1>Wunsch nicht gesendet</h1>
          <p>Das Formular gehört zu keiner aktiven Veranstaltung mehr.</p>
          <a class="action" href="/wunsch">Gastseite neu öffnen</a></section>`), "text/html");
      }
      if (error.status === 429 && error.retryAfter !== undefined) res.setHeader("Retry-After",String(error.retryAfter));
      else if (error.status === 429 && state.restriction && "waitSeconds" in state.restriction) {
        res.setHeader("Retry-After", String(state.restriction.waitSeconds));
      }
      const paused = error.status === 409;
      const message = paused ? "Dein Wunsch wurde nicht gesendet. Sende ihn nach der Pause erneut." : error.message;
      return reply(res, error.status, guest(state, form, message), "text/html");
    }
    return redirect(res, "/wunsch/bestaetigt");
  }
  reply(res, 404, "Nicht gefunden.");
  };
  return async (req: IncomingMessage, res: ServerResponse) => {
    if(config.mode==="local")return dispatch(req,res);
    const source=checkProductionRequest(req,config);
    const stream=req.method==="GET"&&(req.url==="/wunsch/aktuell"||req.url==="/annahme/status");
    return budget.run(res,{stream,post:req.method==="POST",source},lease=>dispatch(req,res,lease));
  };
}
