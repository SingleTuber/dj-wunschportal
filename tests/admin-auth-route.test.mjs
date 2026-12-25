import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { EventEmitter } from "node:events";
import { randomBytes } from "node:crypto";
import { createAdminAuthRoute } from "../dist/admin/src/auth-route.mjs";
import { createAdminPortal } from "../dist/admin/src/portal-route.mjs";
import { ChallengeStore, SessionStore, LoginGate, adminCookies } from "../dist/admin/src/auth-state.mjs";
import { parseWebConfig, paths } from "../dist/shared/runtime-config.mjs";
import { fail, reply } from "../dist/shared/portal-http.mjs";
import { webHandler } from "../dist/shared/health-server.mjs";

const proof = randomBytes(32);
const config = parseWebConfig("admin", {
  MWP_MODE:"production", MWP_CORE_ADMIN_SOCKET: paths.admin,
  MWP_ADMIN_CREDENTIAL_FILE:paths.credentials,
  MWP_LISTEN_ADDRESSES:"172.29.221.2,fd42:abcd:221::2", MWP_TRUSTED_PROXY_PEERS:"172.29.221.1,fd42:abcd:221::1",
  MWP_PUBLIC_GUEST_ORIGIN:"https://music.example.test", MWP_ADMIN_ORIGIN:"https://dj.example.test",
  MWP_PROXY_SECRET_FILE: paths.proxyProof
}, () => proof);
const eventId = "abcd-1234";
class Response extends EventEmitter {
  statusCode = 0; headers = {}; headersSent = false; writableEnded = false; destroyed = false; body = "";
  setHeader(k,v){this.headers[k.toLowerCase()]=v;return this;}
  writeHead(status,h={}){this.statusCode=status;Object.assign(this.headers,h);this.headersSent=true;return this;}
  end(body=""){this.body=body;this.writableEnded=true;this.emit("close");return this;}
  destroy(){this.destroyed=true;this.emit("close");return this;}
}
function request(method,path,{cookie,form,overrides={},peer=config.proxyPeers[0],raw=[],rawBody}={}){
  const headers = { host:config.authority, "x-mwp-proxy-proof":proof.toString("base64url"), "x-mwp-client-ip":"192.0.2.1",
    ...(method==="POST"?{origin:config.origin,"content-type":"application/x-www-form-urlencoded"}:{}),
    ...(cookie?{cookie}:{}), ...overrides};
  const req=Readable.from(rawBody !== undefined ? [Buffer.from(rawBody)] : form ? [Buffer.from(new URLSearchParams(form).toString())] : []);
  Object.assign(req,{method,url:path,headers,socket:{remoteAddress:peer},
    rawHeaders:[...Object.entries(headers).filter(([,v])=>v!==undefined).flat(),...raw]});
  return req;
}
function setup(t){
  let now=0, list=null, verifyCalls=0;
  const calls=[], streams=[];
  const core = {
    async callCore(path,method="GET",form){
      calls.push({path,method,fields:form?Object.fromEntries(form):undefined});
      if(path==="/requests") return JSON.stringify(list);
      if(path==="/event/start") list={event:{id:eventId,name:"Synthetic test"},paused:false,limits:{maxOpen:2,cooldownSeconds:30},
        open:[{id:1,title:"Test title",artist:"Test artist",status:"received"}],played:[],rejected:[]};
      return "{}";
    },
    relayEvents(res){streams.push(res);res.writeHead(200,{"content-type":"text/event-stream"});}
  };
  const sessions=new SessionStore(()=>now);
  t.after(()=>sessions.close());
  const challenges=new ChallengeStore(()=>now);
  const gate=new LoginGate({async verify(name,password){
    verifyCalls++;
    return name==="test-dj" && password==="synthetic-only" ? {id:"test-dj",role:"DJ_OPERATOR"}:undefined;
  }},()=>now);
  const business=createAdminPortal(core);
  const route=createAdminAuthRoute(config,business,challenges,sessions,gate);
  async function send(method,path,opts){
    const res=new Response();
    try{await route(request(method,path,opts),res);}catch(e){fail(res,e);}
    return res;
  }
  async function login(){
    const pre=await send("GET","/login");
    assert.equal(pre.statusCode,200);
    const cookie=pre.headers["set-cookie"].split(";")[0];
    const csrf=pre.body.match(/name="csrf" value="([^"]+)"/)[1];
    const logged=await send("POST","/login",{cookie,form:{csrf,name:"test-dj",password:"synthetic-only"}});
    assert.equal(logged.statusCode,303);
    const newCookie=logged.headers["set-cookie"][0].split(";")[0];
    const token=newCookie.split("=")[1];
    return {cookie:newCookie,csrf:sessions.lookup(token).csrf,token};
  }
  return {send,login,calls,streams,sessions,route,setNow:v=>now=v,verifyCalls:()=>verifyCalls};
}
const pageRoutes=["/","/limits","/qr","/veranstaltung/"+eventId+"/beenden"];
const protectedReads=["/liste","/liste.js","/gastlink.svg","/ereignisse"];
const writes=[
  ["/veranstaltung/starten",{name:"Demo"}],
  ["/veranstaltung/beenden",{eventId,confirm:"yes"}],
  ["/annahme/pausieren",{eventId}],
  ["/annahme/oeffnen",{eventId}],
  ["/limits",{eventId,expectedMaxOpen:"2",expectedCooldownSeconds:"30",maxOpen:"3",cooldownSeconds:"30"}],
  ["/wuensche/1/vormerken",{eventId}],
  ["/wuensche/1/gespielt",{eventId}],
  ["/wuensche/1/ablehnen",{eventId}],
  ["/logout",{}]
];
test("every business route requires session, login endpoints never trigger Core IPC",async t=>{
  const s=setup(t);
  for(const path of pageRoutes){const r=await s.send("GET",path);assert.equal(r.statusCode,303,path);assert.equal(r.headers.location,"/login");}
  for(const path of protectedReads)assert.equal((await s.send("GET",path)).statusCode,401,path);
  for(const [path,form] of writes)assert.equal((await s.send("POST",path,{form})).statusCode,401,path);
  for(const path of ["/health","/ready","/wunsch","/not-found"])assert.equal((await s.send("GET",path)).statusCode,404);
  assert.equal((await s.send("POST","/login",{form:{name:"test-dj",password:"synthetic-only"}})).statusCode,403);
  assert.equal(s.verifyCalls(),0);
  assert.deepEqual(s.calls,[]);
});
test("login checks proof, peer, host, Origin and single-use prelogin CSRF before verification",async t=>{
  const s=setup(t), a=await s.send("GET","/login");
  const cookie=a.headers["set-cookie"].split(";")[0], csrf=a.body.match(/name="csrf" value="([^"]+)"/)[1];
  const form={name:"test-dj",password:"synthetic-only",csrf};
  for(const opts of [
    {overrides:{"x-mwp-proxy-proof":undefined}},
    {overrides:{origin:undefined}},
    {overrides:{origin:"https://music.example.test"}},
    {overrides:{host:"music.example.test"}},
    {peer:"172.29.221.99"},
    {raw:["Origin",config.origin]}
  ])assert.equal((await s.send("POST","/login",{cookie,form,...opts})).statusCode,403);
  assert.equal(s.verifyCalls(),0);
  assert.equal((await s.send("POST","/login",{cookie,form})).statusCode,303);
  assert.equal((await s.send("POST","/login",{cookie,form})).statusCode,403);
  assert.equal(s.verifyCalls(),1);
  assert.deepEqual(s.calls,[]);
});
test("failed login rotates challenge without revealing account or leaking form values",async t=>{
  const s=setup(t), a=await s.send("GET","/login");
  const cookie=a.headers["set-cookie"].split(";")[0], csrf=a.body.match(/name="csrf" value="([^"]+)"/)[1];
  const r=await s.send("POST","/login",{cookie,form:{name:"test-dj",password:"wrong-synthetic",csrf}});
  assert.equal(r.statusCode,401);
  assert.doesNotMatch(r.body,/wrong-synthetic|test-dj/);
  assert.notEqual(r.headers["set-cookie"].split(";")[0],cookie);
  assert.equal((await s.send("POST","/login",{cookie,form:{name:"test-dj",password:"synthetic-only",csrf}})).statusCode,403);
  assert.equal(s.calls.length,0);
});
test("authorized actual UI carries CSRF on event start, list actions, limits, confirmation and logout",async t=>{
  const s=setup(t), {cookie,csrf}=await s.login();
  function checkForms(body){
    const forms=[...body.matchAll(/<form\b[^>]*method="post"[^>]*>[\s\S]*?<\/form>/g)];
    assert.ok(forms.length>0);
    for(const entry of forms)assert.ok(entry[0].includes('name="csrf" value="'+csrf+'"'),entry[0]);
  }
  checkForms((await s.send("GET","/",{cookie})).body);
  const r=await s.send("POST","/veranstaltung/starten",{cookie,form:{name:"Synthetic event",csrf}});
  assert.equal(r.statusCode,303);
  assert.deepEqual(s.calls.at(-1),{path:"/event/start",method:"POST",fields:{name:"Synthetic event"}});
  for(const path of ["/","/liste","/limits","/veranstaltung/"+eventId+"/beenden"])checkForms((await s.send("GET",path,{cookie})).body);
  assert.equal((await s.send("GET","/gastlink.svg",{cookie})).statusCode,200);
});
test("every POST rejects missing, wrong, repeated CSRF, unknown fields and cross-origin before Core",async t=>{
  // Independent auth cases must not exhaust the new shared POST burst budget.
  // Limits themselves are exercised separately in traffic-budget.test.mjs.
  for(const [path,form] of writes){
    const s=setup(t), {cookie,csrf}=await s.login();
    for(const invalid of [form,{...form,csrf:"invalid"},[...Object.entries(form),["csrf",csrf],["csrf",csrf]],{...form,csrf,extra:"x"}])
      assert.equal((await s.send("POST",path,{cookie,form:invalid})).statusCode,403,path);
    assert.equal((await s.send("POST",path,{cookie,form:{...form,csrf},overrides:{origin:"https://wrong.example.test"}})).statusCode,403,path);
    assert.deepEqual(s.calls,[]);
    const r=await s.send("POST",path,{cookie,form:{...form,csrf}});
    assert.equal(r.statusCode,303,path);
    if(path!=="/logout")assert.deepEqual(s.calls.at(-1).fields,form);
  }
});
test("logout and timed expiration terminate live responses; automatic list/SSE do not renew idle",async t=>{
  const s=setup(t), a=await s.login();
  const stream=await s.send("GET","/ereignisse",{cookie:a.cookie});
  assert.equal(stream.statusCode,200);
  const logout=await s.send("POST","/logout",{cookie:a.cookie,form:{csrf:a.csrf}});
  assert.equal(logout.statusCode,303);
  assert.ok(stream.destroyed);
  assert.match(logout.headers["set-cookie"][0],/Max-Age=0$/);
  assert.equal((await s.send("GET","/liste",{cookie:a.cookie})).statusCode,401);
  const b=await s.login();
  s.setNow(59*60000);
  assert.equal((await s.send("GET","/liste",{cookie:b.cookie})).statusCode,200);
  const live=await s.send("GET","/ereignisse",{cookie:b.cookie});
  s.setNow(60*60000);s.sessions.sweep();
  assert.ok(live.destroyed);
  assert.equal((await s.send("GET","/ereignisse",{cookie:b.cookie})).statusCode,401);
});
test("existing production release gate remains unconditional even if a fully constructed auth route is supplied",async t=>{
  const s=setup(t), {cookie}=await s.login();
  const route=webHandler(config,s.route,async()=>true,()=>true);
  const res=new Response();
  await assert.rejects(()=>route(request("GET","/",{cookie}),res),err=>err.status===503);
  assert.deepEqual(s.calls,[]);
  assert.equal(s.streams.length,0);
});

test("protected forms reject ambiguous Content-Type and invalid percent/UTF-8 before credential verification",async t=>{
  const s=setup(t);
  for(const [suffix,opts,status] of [
    ["%FF",{},400],["%ZZ",{},400],["%C0%AF",{},400],
    ["synthetic-only",{raw:["Content-Type","application/x-www-form-urlencoded"]},415],
    ["synthetic-only",{overrides:{"content-type":"application/x-www-form-urlencoded;charset=iso-8859-1"}},415]
  ]){
    const pre=await s.send("GET","/login");
    const cookie=pre.headers["set-cookie"].split(";")[0];
    const csrf=pre.body.match(/name="csrf" value="([^"]+)"/)[1];
    const result=await s.send("POST","/login",{cookie,rawBody:"name=test-dj&password="+suffix+"&csrf="+csrf,...opts});
    assert.equal(result.statusCode,status);
    assert.equal((await s.send("POST","/login",{cookie,form:{name:"test-dj",password:"synthetic-only",csrf}})).statusCode,403);
  }
  assert.equal(s.verifyCalls(),0);
  assert.deepEqual(s.calls,[]);
});
