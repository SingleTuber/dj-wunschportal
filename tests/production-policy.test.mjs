import test from "node:test";
import { EventEmitter } from "node:events";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { parseWebConfig, loadCoreConfig, modeOf, paths, normalizeIP, canonicalOrigin } from "../dist/shared/runtime-config.mjs";
import { checkProductionRequest } from "../dist/shared/request-guard.mjs";
import { coreRouteAllowed, enforceCorePolicy } from "../dist/shared/core-policy.mjs";
import { webHandler } from "../dist/shared/health-server.mjs";
import { coreHandler } from "../dist/core/src/server.mjs";
import { openPortal } from "../dist/core/src/portal.mjs";
import { createCoreClient } from "../dist/shared/core-client.mjs";

const proof = randomBytes(32);
const env = {
  MWP_MODE: "production",
  MWP_CORE_GUEST_SOCKET: paths.guest,
  MWP_LISTEN_ADDRESSES: "172.29.220.2,fd42:abcd:220::2",
  MWP_TRUSTED_PROXY_PEERS: "172.29.220.1,fd42:abcd:220::1",
  MWP_PUBLIC_GUEST_ORIGIN: "https://music.example.test",
  MWP_ADMIN_ORIGIN: "https://dj.example.test",
  MWP_PROXY_SECRET_FILE: paths.proxyProof
};
const load = e => parseWebConfig("gateway", e, file => { assert.equal(file, paths.proxyProof); return proof; });
const config = load(env);

test("Produktionsmodus ist explizit, local bleibt loopback-kompatibel", () => {
  assert.deepEqual(parseWebConfig("gateway", { MWP_GATEWAY_PORT: "0" }, () => { throw Error("not used"); }),
    { mode: "local", service: "gateway", port: 0, endpoint: undefined });
  assert.throws(() => modeOf({ MWP_MODE: "typo" }));
  assert.throws(() => modeOf({ MWP_CORE_GUEST_SOCKET: paths.guest }));
  assert.throws(() => load({ ...env, MWP_CORE_ENDPOINT: "/tmp/unsafe.sock" }));
  assert.throws(() => load({ ...env, MWP_CORE_ADMIN_SOCKET: paths.admin }));
  assert.throws(() => load({ ...env, MWP_CORE_GUEST_SOCKET: paths.admin }));
  assert.throws(() => load({ ...env, MWP_LISTEN_ADDRESSES: "0.0.0.0,::" }));
  assert.throws(() => load({ ...env, MWP_LISTEN_ADDRESSES: "127.0.0.1,::1" }));
  assert.throws(() => load({ ...env, MWP_LISTEN_ADDRESSES: "172.29.220.2,172.29.220.3" }));
  assert.throws(() => load({ ...env, MWP_TRUSTED_PROXY_PEERS: env.MWP_LISTEN_ADDRESSES }));
  assert.throws(() => load({ ...env, MWP_ADMIN_ORIGIN: env.MWP_PUBLIC_GUEST_ORIGIN }));
  assert.throws(() => load({ ...env, MWP_PROXY_SECRET_FILE: "/tmp/other" }));
  assert.throws(() => parseWebConfig("gateway", env, () => Buffer.alloc(31)));
  assert.throws(() => load({ ...env, MWP_GATEWAY_PORT: "0" }));
  for (const origin of ["http://music.example.test", "https://music.example.test/path",
    "https://music.example.test:443", "https://user@music.example.test", "https://music.example.test/",
    "https://music.example.test#x", "https://127.0.0.1", "https://music.example.test.",
    "https://music.example.test?x=1", "https://Music.example.test"]) {
    assert.throws(() => canonicalOrigin(origin, "test"), undefined, origin);
  }
  assert.equal(config.authority, "music.example.test");
  assert.equal(config.endpoint, paths.guest);
  const admin = { ...env, MWP_CORE_GUEST_SOCKET: undefined,
    MWP_CORE_ADMIN_SOCKET: paths.admin, MWP_ADMIN_CREDENTIAL_FILE: paths.credentials };
  assert.equal(parseWebConfig("admin", admin, () => proof).origin, env.MWP_ADMIN_ORIGIN);
  assert.throws(() => parseWebConfig("admin", { ...admin, MWP_ADMIN_CREDENTIAL_FILE: undefined }, () => proof));
  const core = { MWP_MODE: "production", MWP_DB_PATH: paths.database,
    MWP_CORE_GUEST_SOCKET: paths.guest, MWP_CORE_ADMIN_SOCKET: paths.admin };
  assert.equal(loadCoreConfig(core).database, paths.database);
  assert.throws(() => loadCoreConfig({ ...core, MWP_DB_PATH: ":memory:" }));
  assert.throws(() => loadCoreConfig({ ...core, MWP_CORE_ENDPOINT: "x" }));
  assert.throws(() => loadCoreConfig({ ...core, MWP_PROXY_SECRET_FILE: paths.proxyProof }));
  assert.equal(normalizeIP("::ffff:172.29.220.1"), "172.29.220.1");
});

function request(method = "GET", url = "/wunsch", extra = {}, peer = config.proxyPeers[0]) {
  const headers = { host: config.authority, "x-mwp-proxy-proof": proof.toString("base64url"),
    "x-mwp-client-ip": "203.0.113.12", ...extra };
  return { method, url, socket: { remoteAddress: peer },
    rawHeaders: Object.entries(headers).filter(([,v])=>v!==undefined).flatMap(([k,v])=>[k,v]), headers };
}
test("Proxy-Proof, direkter Peer, Host und Origin sind voneinander unabhängige Pflichtgrenzen", () => {
  assert.equal(checkProductionRequest(request(), config), "203.0.113.12");
  assert.equal(checkProductionRequest(request("POST", "/wunsch", { origin: config.origin }), config), "203.0.113.12");
  assert.equal(checkProductionRequest(request("GET", "/wunsch", {}, "::ffff:" + config.proxyPeers[0]), config), "203.0.113.12");
  for (const req of [
    request("GET", "/wunsch", {}, "172.29.220.99"),
    request("GET", "/wunsch", { "x-mwp-proxy-proof": undefined }),
    request("GET", "/wunsch", { "x-mwp-proxy-proof": randomBytes(32).toString("base64url") }),
    request("GET", "/wunsch", { "x-mwp-proxy-proof": "anything" }),
    request("GET", "/wunsch", { host: "dj.example.test" }),
    request("GET", "/wunsch", { host: undefined }),
    request("GET", "/wunsch", { origin: "https://bad.example.test" }),
    request("POST", "/wunsch", {}),
    request("POST", "/wunsch", { origin: "null" }),
    request("POST", "/wunsch", { origin: "http://music.example.test", "x-forwarded-proto": "https" }),
    request("GET", "/wunsch", { "x-mwp-client-ip": "not-an-address" }),
    request("GET", "/wunsch", { "x-guest-hash": "a".repeat(64) }),
    request("DELETE", "/wunsch"),
    request("GET", "/foo/../wunsch"), request("GET", "//wunsch"),
    request("GET", "/wunsch?admin=1"), request("GET", "/%77unsch")
  ]) assert.throws(() => checkProductionRequest(req, config));
  for (const key of ["Host", "X-MWP-Proxy-Proof", "Origin", "X-MWP-Client-IP"]) {
    const req = request("POST", "/wunsch", { origin: config.origin });
    req.rawHeaders.push(key, req.headers[key.toLowerCase()]);
    assert.throws(() => checkProductionRequest(req, config));
  }
  // Forwarded fields neither confer authorization nor override validated direct values.
  assert.equal(checkProductionRequest(request("GET", "/wunsch", { "x-forwarded-host": "evil.invalid",
    "x-forwarded-proto": "http", forwarded: "for=1.2.3.4" }), config), "203.0.113.12");
});

const guestRoutes = [["GET","/submissions"],["GET","/submissions/events"],["POST","/requests"]];
const adminRoutes = [["GET","/requests"],["GET","/events"],["POST","/event/start"],["POST","/event/end"],
  ["POST","/submissions/limits"],["POST","/submissions/pause"],["POST","/submissions/resume"],
  ["POST","/requests/123/reserved"],["POST","/requests/123/played"],["POST","/requests/123/rejected"]];
test("Methoden-/Routenmatrix: Fremd-Scope und mehrdeutige Pfade Default-Deny", () => {
  for (const [m,p] of guestRoutes) {
    assert.equal(coreRouteAllowed("guest", m,p), true); assert.equal(coreRouteAllowed("admin",m,p),false);
  }
  for (const [m,p] of adminRoutes) {
    assert.equal(coreRouteAllowed("admin",m,p),true); assert.equal(coreRouteAllowed("guest",m,p),false);
  }
  for (const [m,p] of [["GET","/health"],["POST","/tables/1/requests"],["GET","/submissions?x=1"],
    ["POST","/requests/9007199254740992/played"],["POST","/requests/01/played"],["POST","/requests/1/../played"],
    ["POST","/requests/%31/played"],["POST","//requests"],["GET","http://host/requests"],["PUT","/requests"]]) {
    assert.equal(coreRouteAllowed("guest",m,p),false); assert.equal(coreRouteAllowed("admin",m,p),false);
  }
  assert.equal(coreRouteAllowed("local","POST","/tables/1/requests"),true);
  assert.equal(coreRouteAllowed("local","GET","/health"),true);
  for (const scope of ["guest","admin"]) {
    assert.equal(coreRouteAllowed(scope,"GET","/health/live"),true);
    assert.equal(coreRouteAllowed(scope,"GET","/health/ready"),true);
  }
  const guestReq = { method:"GET", url:"/submissions", rawHeaders:["X-Guest-Hash","a".repeat(64),"X-Guest-Event-Id","00000000-0000-4000-8000-000000000001"] };
  assert.doesNotThrow(()=>enforceCorePolicy("guest",guestReq));
  assert.throws(()=>enforceCorePolicy("guest",{...guestReq,rawHeaders:[...guestReq.rawHeaders,"x-guest-hash","b".repeat(64)]}));
  assert.throws(()=>enforceCorePolicy("guest",{...guestReq,rawHeaders:["x-guest-hash","garbage"]}));
  assert.throws(()=>enforceCorePolicy("admin",{...guestReq,url:"/requests"}));
});

function response() {
  return Object.assign(new EventEmitter(),{ statusCode:0, body:"", headersSent:false, destroyed:false,writableEnded:false,
    writeHead(status){this.statusCode=status;this.headersSent=true;return this;},
    end(body=""){this.body=body;this.writableEnded=true;this.emit("finish");return this;} });
}
test("Core-Guard greift vor dem Dispatcher; Readiness und Liveness bleiben getrennt",async()=>{
  let called=0, usable=true;
  const portal={ isReady:()=>usable, isOperational:()=>usable, recordDatabaseError(){}, async route(req,res){called++;res.writeHead(204).end();} };
  const handler=coreHandler(portal,"guest",()=>true);
  for(const [method,url] of adminRoutes){
    const res=response(); await handler({method,url,rawHeaders:[]},res);assert.equal(res.statusCode,403);
  }
  assert.equal(called,0);
  const valid=response();await handler({method:"GET",url:"/submissions",rawHeaders:[]},valid);assert.equal(valid.statusCode,204);assert.equal(called,1);
  usable=false;
  const health=response(), ready=response(), denied=response();
  await handler({method:"GET",url:"/health/live",rawHeaders:[]},health);
  await handler({method:"GET",url:"/health/ready",rawHeaders:[]},ready);
  await handler({method:"GET",url:"/submissions",rawHeaders:[]},denied);
  assert.equal(health.statusCode,200);assert.equal(ready.statusCode,503);assert.equal(denied.statusCode,503);
  assert.equal(JSON.parse(ready.body).ready,false);assert.equal(called,1);
});

test("Produktions-Webgates sind selbst mit gültigem Proof gesperrt; Health liegt nicht am Weblistener",async()=>{
  const admin={...config,service:"admin"};
  for(const c of [config,admin]){
    let called=0;
    const handler=webHandler(c,async()=>{called++;},async()=>true,()=>true);
    await assert.rejects(handler(request("GET","/wunsch"),response()),e=>e.status===503);
    await assert.rejects(handler(request("GET","/health/live"),response()),e=>e.status===404);
    await assert.rejects(handler(request("POST","/wunsch",{origin:config.origin}),response()),e=>e.status===503);
    assert.equal(called,0);
  }
  const client=createCoreClient(config);
  await assert.rejects(client.callCore("/requests","GET"),e=>e.status===403);
  await assert.rejects(client.callCore("/event/start","POST",new URLSearchParams()),e=>e.status===403);
});
test("Reale SQLite-Abfragen und ungelöster Schreibfehler beeinflussen Core-Readiness",()=>{
  const old=process.env.MWP_DB_PATH;process.env.MWP_DB_PATH=":memory:";
  const p=openPortal();
  try{
    assert.equal(p.isReady(),true);
    p.recordDatabaseError(Object.assign(new Error("synthetic busy"),{errcode:5}));
    assert.equal(p.isReady(),true);
    p.recordDatabaseError(Object.assign(new Error("synthetic disk full"),{errcode:13}));
    assert.equal(p.isReady(),false);
    p.stopStreams();assert.equal(p.isReady(),false);
  }finally{p.close();if(old===undefined)delete process.env.MWP_DB_PATH;else process.env.MWP_DB_PATH=old;}
});
