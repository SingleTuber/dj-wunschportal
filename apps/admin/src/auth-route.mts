import type { IncomingMessage, ServerResponse } from "node:http";
import type { ProductionWebConfig } from "../../shared/runtime-config.mjs";
import { TrafficBudget, trafficPolicies } from "../../shared/traffic-budget.mjs";
import { checkProductionRequest } from "../../shared/request-guard.mjs";
import { HttpError, readForm, redirect, reply } from "../../shared/portal-http.mjs";
import { escapeHtml, page } from "../../shared/page.mjs";
import { ChallengeStore, SessionStore, LoginGate, adminCookie, adminCookies, readAdminCookie, validCsrf, type SessionView } from "./auth-state.mjs";

export type AuthContext = { session: SessionView; form?: URLSearchParams };
export type AdminRoute = (req: IncomingMessage, res: ServerResponse, auth?: AuthContext) => Promise<void>;
export function csrfField(csrf?: string) {
  return csrf === undefined ? "" : '<input type="hidden" name="csrf" value="' + escapeHtml(csrf) + '">';
}
export function logoutForm(csrf?: string) {
  return csrf === undefined ? "" : '<form method="post" action="/logout">' + csrfField(csrf) + '<button class="quiet">Abmelden</button></form>';
}
const pages = new Set(["/", "/limits", "/qr"]);
const reads = new Set(["/", "/limits", "/qr", "/gastlink.svg", "/liste", "/liste.js", "/ereignisse"]);
const postFields = new Map<string, readonly string[]>([
  ["/veranstaltung/starten", ["name"]],
  ["/veranstaltung/beenden", ["eventId", "confirm"]],
  ["/limits", ["eventId", "expectedMaxOpen", "expectedCooldownSeconds", "maxOpen", "cooldownSeconds"]],
  ["/annahme/pausieren", ["eventId"]],
  ["/annahme/oeffnen", ["eventId"]],
  ["/logout", []]
]);
function fieldsFor(path: string): readonly string[] | undefined {
  const match = /^\/wuensche\/([1-9]\d*)\/(vormerken|gespielt|ablehnen)$/.exec(path);
  if (match && Number.isSafeInteger(Number(match[1]))) return ["eventId"];
  return postFields.get(path);
}
function exactFields(form: URLSearchParams, allowed: readonly string[]): boolean {
  return [...form.keys()].every(name => allowed.includes(name)) &&
    allowed.every(name => form.getAll(name).length === 1);
}
function loginPage(csrf: string, error = false) {
  return page("DJ-Anmeldung", '<section><h1>DJ-Anmeldung</h1>' +
    (error ? '<p role="alert">Anmeldung nicht möglich. Prüfe deine Eingaben und versuche es erneut.</p>' : '') +
    '<form method="post" action="/login">' + csrfField(csrf) +
    '<label for="name">Benutzername</label><input id="name" name="name" autocomplete="username" required maxlength="64">' +
    '<label for="password">Passwort</label><input id="password" name="password" type="password" autocomplete="current-password" required maxlength="256">' +
    '<button class="submit">Anmelden</button></form></section>');
}
function unauthorized(): never { throw new HttpError(401, "Bitte melde dich erneut an."); }
function forbidden(): never { throw new HttpError(403, "Diese Anfrage ist nicht freigegeben."); }
function unavailable(res: ServerResponse, retryAfter: number) {
  res.setHeader("Retry-After", String(retryAfter));
  reply(res, 429, page("Anmeldung", '<p role="alert">Zu viele gleichzeitige Versuche. Bitte warte kurz.</p><a href="/login">Erneut anmelden</a>'), "text/html");
}
// This factory deliberately does not start a listener or bypass webHandler's existing
// production 503 gate. It is exercised with synthetic requests in isolated tests only.
export function createAdminAuthRoute(config: ProductionWebConfig, route: AdminRoute, challenges: ChallengeStore,
    sessions: SessionStore, login: LoginGate): AdminRoute {
  if (config.mode !== "production" || config.service !== "admin") throw new Error("Admin security configuration required.");
  const budget=new TrafficBudget(trafficPolicies.admin);
  const dispatch: AdminRoute = async (req, res) => {
    const client = checkProductionRequest(req, config);
    const path = req.url ?? "";
    const sessionCookie = readAdminCookie(req.rawHeaders, adminCookies.session);
    const challengeCookie = readAdminCookie(req.rawHeaders, adminCookies.login);
    function showLogin(status: number, error = false) {
      const challenge = challenges.issue(challengeCookie);
      if (!challenge) return unavailable(res, 600);
      res.setHeader("Set-Cookie", adminCookie("login", challenge.cookie));
      reply(res, status, loginPage(challenge.csrf, error), "text/html");
    }
    if (path === "/login" && req.method === "GET") {
      if (sessions.lookup(sessionCookie)) return redirect(res, "/");
      return showLogin(200);
    }
    if (path === "/login" && req.method === "POST") {
      let form: URLSearchParams;
      try { form = await readForm(req, true); }
      catch (error) { challenges.consume(challengeCookie, new URLSearchParams()); throw error; }
      if (!challenges.consume(challengeCookie, form) || !exactFields(form, ["name", "password", "csrf"])) forbidden();
      const result = await login.verify(form.get("name")!, form.get("password")!, client);
      if (res.destroyed || res.writableEnded) return;
      if (result.status === "busy" || result.status === "limited") {
        res.setHeader("Set-Cookie", adminCookie("login", null));
        return unavailable(res, result.retryAfter);
      }
      if (result.status !== "accepted") return showLogin(401, true);
      const cookie = sessions.issue(result.principal, sessionCookie);
      if (!cookie) return unavailable(res, 60);
      res.setHeader("Set-Cookie", [adminCookie("session", cookie), adminCookie("login", null)]);
      return redirect(res, "/");
    }
    const confirmation = /^\/veranstaltung\/[a-f0-9-]+\/beenden$/.test(path);
    const history=/^\/verlauf\/[a-f0-9-]{36}\/(open|played|rejected)\/[1-9]\d{0,15}$/.test(path);
    const get = req.method === "GET" && (reads.has(path) || confirmation || history);
    const fields = req.method === "POST" ? fieldsFor(path) : undefined;
    if (!get && fields === undefined) throw new HttpError(404, "Nicht gefunden.");
    const session = sessions.lookup(sessionCookie);
    if (!session) {
      if (get && (pages.has(path) || confirmation || history)) return redirect(res, "/login");
      unauthorized();
    }
    if (get) {
      if (path === "/ereignisse") {
        // Destroying the response triggers the existing IPC relay's close handler,
        // which also terminates the upstream request and stream.
        const release = sessions.bindStream(sessionCookie, () => res.destroy());
        if (!release) return unavailable(res, 15);
        res.once("close", release);
        try { await route(req, res, { session }); }
        catch (error) { release(); throw error; }
        return;
      }
      const current = sessions.lookup(sessionCookie, pages.has(path) || confirmation || history);
      if (!current) unauthorized();
      return route(req, res, { session: current });
    }
    const form = await readForm(req, true);
    const current = sessions.lookup(sessionCookie);
    if (!current) unauthorized();
    if (!validCsrf(current.csrf, form) || !exactFields(form, ["csrf", ...fields!])) forbidden();
    if (path === "/logout") {
      sessions.revoke(sessionCookie);
      res.setHeader("Set-Cookie", [adminCookie("session", null), adminCookie("login", null)]);
      return redirect(res, "/login");
    }
    // Never pass the CSRF token or unapproved fields to a business/IPC handler.
    const approved = new URLSearchParams(fields!.map(name => [name, form.get(name)!] as [string, string]));
    const active = sessions.lookup(sessionCookie, true);
    if (!active) unauthorized();
    return route(req, res, { session: active, form: approved });
  };
  return async (req,res)=>{
    const source=checkProductionRequest(req,config);
    return budget.run(res,{source,post:req.method==="POST",stream:req.method==="GET"&&req.url==="/ereignisse"},()=>dispatch(req,res));
  };
}
