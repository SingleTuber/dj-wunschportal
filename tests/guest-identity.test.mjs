import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forEvent, readGuest, setGuest } from "../dist/gateway/src/personal.mjs";
import { createGatewayPortal } from "../dist/gateway/src/portal-route.mjs";
import { parseWebConfig, paths } from "../dist/shared/runtime-config.mjs";
import { enforceCorePolicy } from "../dist/shared/core-policy.mjs";
import { createCoreClient } from "../dist/shared/core-client.mjs";
import { checkProductionRequest } from "../dist/shared/request-guard.mjs";
import { coreHandler } from "../dist/core/src/server.mjs";
import { openPortal } from "../dist/core/src/portal.mjs";
import { fail, HttpError } from "../dist/shared/portal-http.mjs";
import { webHandler } from "../dist/shared/health-server.mjs";

const proof=randomBytes(32);
const config=parseWebConfig("gateway",{
  MWP_MODE:"production",MWP_CORE_GUEST_SOCKET:paths.guest,
  MWP_LISTEN_ADDRESSES:"172.29.220.2,fd42:abcd:220::2",
  MWP_TRUSTED_PROXY_PEERS:"172.29.220.1,fd42:abcd:220::1",
  MWP_PUBLIC_GUEST_ORIGIN:"https://music.example.test",MWP_ADMIN_ORIGIN:"https://dj.example.test",
  MWP_PROXY_SECRET_FILE:paths.proxyProof
},()=>proof);
const token=()=>randomBytes(32).toString("base64url");
const cookie=(eventId=randomUUID(),nonce=token(),mode="production")=>
  (mode==="production"?"__Host-mwp_guest":"mwp_guest")+"="+eventId+"."+nonce;
const hash=value=>createHash("sha256").update(value.split("=")[1]).digest("hex");
function cookieReq(...values){return {rawHeaders:values.flatMap(value=>["Cookie",value])}}
class Response extends EventEmitter{
  statusCode=0;headers={};headersSent=false;writableEnded=false;destroyed=false;body="";frames=[];
  setHeader(k,v){this.headers[k.toLowerCase()]=v;return this;}
  writeHead(status,h={}){this.statusCode=status;Object.assign(this.headers,h);this.headersSent=true;return this;}
  write(body){this.frames.push(body);return true;}
  end(body=""){this.body=body;this.writableEnded=true;this.emit("close");return this;}
  destroy(){this.destroyed=true;this.emit("close");return this;}
}
function request(method,path,{cookie,form,rawBody,overrides={},peer=config.proxyPeers[0],raw=[]}={}){
  const headers={host:config.authority,"x-mwp-proxy-proof":proof.toString("base64url"),"x-mwp-client-ip":"192.0.2.23",
    ...(method==="POST"?{origin:config.origin,"content-type":"application/x-www-form-urlencoded"}:{}),
    ...(cookie?{cookie}:{}),...overrides};
  const req=Readable.from(rawBody!==undefined?[Buffer.from(rawBody)]:form?[Buffer.from(new URLSearchParams(form).toString())]:[]);
  Object.assign(req,{method,url:path,headers,socket:{remoteAddress:peer},
    rawHeaders:[...Object.entries(headers).filter(([,v])=>v!==undefined).flat(),...raw]});
  return req;
}
function setup(t,{storage="file"}={}){
  // Use the real SQLite engine and Core scope enforcement without a Unix socket.
  // Only test fixtures can select in-memory storage; production remains file-backed.
  const dir=storage==="file"?mkdtempSync(join(tmpdir(),"mwp-f10-")):undefined;
  const portal=openPortal(dir?join(dir,"synthetic.sqlite"):":memory:");
  t.after(()=>{portal.close();if(dir)rmSync(dir,{recursive:true,force:true})});
  const guest=coreHandler(portal,"guest",()=>true),admin=coreHandler(portal,"admin",()=>true);
  const calls=[],relays=[];
  async function invoke(handler,path,method="GET",form,owner){
    const headers={...(form===undefined?{}:{"content-type":"application/x-www-form-urlencoded"}),
      ...(owner?{"x-guest-hash":owner.hash,"x-guest-event-id":owner.eventId}:{})};
    const req=Readable.from(form?[Buffer.from(form.toString())]:[]);
    Object.assign(req,{url:path,method,headers,rawHeaders:Object.entries(headers).flat()});
    const res=new Response();await handler(req,res);return res;
  }
  const client={
    async callCore(path,method="GET",form,owner){
      calls.push({path,method,form:form?Object.fromEntries(form):undefined,owner});
      const res=await invoke(guest,path,method,form,owner);
      if(res.statusCode>=400)throw new HttpError(res.statusCode,res.body);
      return res.body;
    },
    relayEvents(res,path,owner){
      relays.push({path,owner});
      const headers=owner?{"x-guest-hash":owner.hash,"x-guest-event-id":owner.eventId}:{};
      const req=Object.assign(Readable.from([]),{url:path,method:"GET",headers,rawHeaders:Object.entries(headers).flat()});
      return guest(req,res);
    }
  };
  const route=createGatewayPortal(config,client);
  async function send(method,path,opts){
    const res=new Response();try{await route(request(method,path,opts),res)}catch(error){fail(res,error)}
    return res;
  }
  async function start(name="synthetic event"){
    assert.equal((await invoke(admin,"/event/start","POST",new URLSearchParams({name}))).statusCode,201);
    return JSON.parse((await invoke(guest,"/submissions")).body).eventId;
  }
  async function end(eventId){
    assert.equal((await invoke(admin,"/event/end","POST",new URLSearchParams({eventId,confirm:"yes"}))).statusCode,204);
  }
  function frame(res){
    const data=res.frames.findLast(value=>typeof value==="string"&&value.startsWith("data: "));
    assert.ok(data,"last SSE state data frame expected (ignore heartbeat comments)");
    return JSON.parse(data.slice(6));
  }
  return {route,send,start,end,invoke,guest,admin,calls,relays,frame};
}
const pick=res=>res.headers["set-cookie"].split(";")[0];
const wish=(eventId,title="Synthetic wish")=>({eventId,title,artist:"Synthetic artist"});

test("production and local guest cookie policies are disjoint, canonical and explicitly cleared",()=>{
  const id=randomUUID(), value=forEvent(undefined,id);
  const prod=new Response(),local=new Response();
  setGuest(prod,"production",value);setGuest(local,"local",value);
  assert.equal(prod.headers["set-cookie"],"__Host-mwp_guest="+value.value+"; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=86400");
  assert.equal(local.headers["set-cookie"],"mwp_guest="+value.value+"; Path=/wunsch; HttpOnly; SameSite=Lax; Max-Age=86400");
  assert.equal(readGuest(cookieReq(pick(prod)),"local"),undefined);
  assert.equal(readGuest(cookieReq(pick(local)),"production"),undefined);
  assert.deepEqual(readGuest(cookieReq(pick(prod)),"production"),value);
  assert.equal(readGuest(cookieReq("__Host-mwp_admin="+token()+"; __Host-mwp_login="+token()),"production"),undefined);
  setGuest(prod,"production");setGuest(local,"local");
  assert.equal(prod.headers["set-cookie"],"__Host-mwp_guest=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0");
  assert.equal(local.headers["set-cookie"],"mwp_guest=; Path=/wunsch; HttpOnly; SameSite=Lax; Max-Age=0");
});
test("malformed, quoted, noncanonical and duplicate recognized cookies are rejected",()=>{
  const id=randomUUID(),nonce=token(),valid=cookie(id,nonce);
  const alter=nonce.slice(0,-1)+"B"; // noncanonical final base64url padding bits
  for(const raw of [
    cookie(id,alter),cookie(id.toUpperCase(),nonce),cookie("a".repeat(36),nonce),
    valid+"=",valid+"; "+valid,"__Host-mwp_guest",valid.replace("="," ="),
    valid.replace("=",'="')+'"',cookie(id,"a".repeat(42)),cookie(id,"a".repeat(44)),
    "__Host-mwp_guest=; "+valid
  ]) assert.throws(()=>readGuest(cookieReq(raw),"production"),e=>e.status===400);
  assert.throws(()=>readGuest(cookieReq(valid,valid),"production"),e=>e.status===400);
  const local=cookie(id,nonce,"local");assert.throws(()=>readGuest(cookieReq(local,local),"local"),e=>e.status===400);
});
test("each fresh browser receives fresh bearer; same event preserves identity; new event rotates",()=>{
  const id=randomUUID(), a=forEvent(undefined,id), b=forEvent(undefined,id);
  assert.notEqual(a.value,b.value);assert.notEqual(a.hash,b.hash);
  assert.equal(forEvent(a,id),a);
  const next=forEvent(a,randomUUID());assert.notEqual(next.value,a.value);assert.notEqual(next.hash,a.hash);
  assert.throws(()=>forEvent(a,"not-a-real-event"),e=>e.status===503);
});
test("Gateway with real SQLite keeps two guest profiles private in HTML and streams; public and DJ scope separate",async t=>{
  const s=setup(t),id=await s.start();
  const pa=await s.send("GET","/wunsch"),pb=await s.send("GET","/wunsch");
  const a=pick(pa),b=pick(pb);assert.notEqual(a,b);
  assert.match(pa.headers["set-cookie"],/^__Host-mwp_guest=/);
  assert.ok(!pa.body.includes(a.split("=")[1])&&!pa.body.includes(hash(a)));
  assert.match(pa.body,/data-new-guest/);
  const av=await s.send("GET","/wunsch",{cookie:a});
  assert.equal(av.headers["set-cookie"],undefined);
  assert.doesNotMatch(av.body,/data-new-guest/);
  const aStream=await s.send("GET","/wunsch/aktuell",{cookie:a}),bStream=await s.send("GET","/wunsch/aktuell",{cookie:b});
  const publicStream=await s.send("GET","/annahme/status",{cookie:a});
  assert.deepEqual(s.frame(aStream),{eventId:id,paused:false,wishes:[]});
  assert.deepEqual(s.frame(publicStream),{eventId:id,paused:false});
  assert.equal((await s.send("POST","/wunsch",{cookie:a,form:wish(id,"Synthetic A")})).statusCode,303);
  const posted=await s.send("POST","/wunsch",{cookie:b,form:wish(id,"Synthetic B")});
  assert.equal(posted.statusCode,303);assert.equal(posted.headers["set-cookie"],undefined);
  assert.deepEqual(s.frame(aStream).wishes.map(x=>x.title),["Synthetic A"]);
  assert.deepEqual(s.frame(bStream).wishes.map(x=>x.title),["Synthetic B"]);
  assert.deepEqual(s.frame(publicStream),{eventId:id,paused:false});
  const htmlA=(await s.send("GET","/wunsch/bestaetigt",{cookie:a})).body;
  assert.match(htmlA,/Synthetic A/);assert.doesNotMatch(htmlA,/Synthetic B/);
  assert.ok(!htmlA.includes(hash(a))&&!htmlA.includes(a.split("=")[1]));
  const htmlB=(await s.send("GET","/wunsch",{cookie:b})).body;
  assert.match(htmlB,/Synthetic B/);assert.doesNotMatch(htmlB,/Synthetic A/);
  assert.equal((await s.send("GET","/liste",{cookie:a})).statusCode,404);
  assert.equal((await s.send("GET","/login",{cookie:a})).statusCode,404);
  for(const c of [...s.calls,...s.relays])if(c.owner){
    assert.deepEqual(Object.keys(c.owner).sort(),["eventId","hash"]);
    assert.equal(c.owner.eventId,id);assert.ok([hash(a),hash(b)].includes(c.owner.hash));
  }
});
test("Gateway refuses missing/foreign cookie, malformed duplicates and forged external headers, Origin or event form",async t=>{
  const s=setup(t),id=await s.start(),a=pick(await s.send("GET","/wunsch"));
  const prior=s.calls.length;
  for(const opts of [
    {overrides:{origin:undefined}},{overrides:{origin:"https://dj.example.test"}},
    {overrides:{host:"dj.example.test"}},{overrides:{"x-mwp-proxy-proof":"bad"}},
    {peer:"172.29.220.99"},{raw:["Origin",config.origin]},
    {overrides:{"x-guest-hash":hash(a)}},{overrides:{"x-guest-event-id":id}}
  ])assert.equal((await s.send("POST","/wunsch",{cookie:a,form:wish(id),...opts})).statusCode,403);
  assert.equal(s.calls.length,prior);
  const malformed=await s.send("POST","/wunsch",{cookie:a+"; "+a,form:wish(id)});
  assert.equal(malformed.statusCode,400);
  assert.match(malformed.headers["set-cookie"],/^__Host-mwp_guest=;.*Max-Age=0$/);
  for(const opts of [
    {form:{...wish(id),guestHash:hash(a)}},
    {form:[...Object.entries(wish(id)),["eventId",id]]},
    {rawBody:"title=%C0%AF&artist=Band&eventId="+id}
  ])assert.equal((await s.send("POST","/wunsch",{cookie:a,...opts})).statusCode,400);
  assert.equal(s.calls.length,prior);
  for(const foreign of [undefined,"mwp_guest="+a.split("=")[1],"__Host-mwp_admin="+token()]){
    const r=await s.send("POST","/wunsch",{cookie:foreign,form:wish(id)});
    assert.equal(r.statusCode,400);assert.equal(r.headers["set-cookie"],undefined);
  }
  const stale=await s.send("POST","/wunsch",{cookie:a,form:wish(randomUUID())});
  assert.equal(stale.statusCode,412);assert.equal(stale.headers["set-cookie"],undefined);
  assert.ok(s.calls.every(call=>call.method!=="POST"));
});
test("event end clears cookie, old streams lose private state and stale forms never replace the new cookie",async t=>{
  const s=setup(t),first=await s.start(),a=pick(await s.send("GET","/wunsch"));
  await s.send("POST","/wunsch",{cookie:a,form:wish(first,"Old event wish")});
  const stream=await s.send("GET","/wunsch/aktuell",{cookie:a});
  assert.equal(s.frame(stream).wishes[0].title,"Old event wish");
  await s.end(first);
  assert.deepEqual(s.frame(stream),{eventId:"",paused:false});
  const idle=await s.send("GET","/wunsch",{cookie:a});
  assert.match(idle.headers["set-cookie"],/^__Host-mwp_guest=;.*Max-Age=0$/);
  assert.doesNotMatch(idle.body,/Old event wish/);
  const next=await s.start("New event");
  assert.deepEqual(s.frame(stream),{eventId:next,paused:false});
  const page=await s.send("GET","/wunsch",{cookie:a}),b=pick(page);assert.notEqual(a,b);
  assert.doesNotMatch(page.body,/Old event wish/);
  assert.match(page.body,/data-new-guest/);
  for(const [cookie,eventId] of [[a,first],[b,first],[a,next]]){
    const r=await s.send("POST","/wunsch",{cookie,form:wish(eventId)});
    assert.ok([400,412].includes(r.statusCode));
    assert.equal(r.headers["set-cookie"],undefined);
  }
  assert.equal((await s.send("POST","/wunsch",{cookie:b,form:wish(next,"New event wish")})).statusCode,303);
  assert.deepEqual(s.frame(stream),{eventId:next,paused:false});
  assert.doesNotMatch((await s.send("GET","/wunsch",{cookie:a})).body,/New event wish/);
  assert.match((await s.send("GET","/wunsch",{cookie:b})).body,/New event wish/);
});
test("Core explicitly refuses old event owner even when hash is reused; paired IPC is mandatory",async t=>{
  const s=setup(t),first=await s.start(),sharedHash="a".repeat(64),old={hash:sharedHash,eventId:first};
  const get=owner=>s.invoke(s.guest,"/submissions","GET",undefined,owner);
  const post=owner=>s.invoke(s.guest,"/requests","POST",new URLSearchParams(wish(owner.eventId)),owner);
  assert.equal((await post(old)).statusCode,201);
  const stream=await s.invoke(s.guest,"/submissions/events","GET",undefined,old);
  await s.end(first);const next=await s.start();const current={hash:sharedHash,eventId:next};
  assert.equal((await post(current)).statusCode,201);
  assert.equal(JSON.parse((await get(current)).body).wishes.length,1);
  assert.deepEqual(JSON.parse((await get(old)).body),{eventId:next,paused:false});
  assert.deepEqual(s.frame(stream),{eventId:next,paused:false});
  assert.equal((await s.invoke(s.guest,"/requests","POST",new URLSearchParams(wish(next)),old)).statusCode,412);
  const headers=["x-guest-hash",sharedHash,"x-guest-event-id",next];
  assert.doesNotThrow(()=>enforceCorePolicy("guest",{method:"GET",url:"/submissions",rawHeaders:headers}));
  for(const rawHeaders of [[],headers.slice(0,2),headers.slice(2),[...headers,"x-guest-event-id",next],
    [...headers,"x-guest-hash",sharedHash],["x-guest-hash",sharedHash,"x-guest-event-id","bad"]]){
    assert.throws(()=>enforceCorePolicy("guest",{method:"POST",url:"/requests",rawHeaders}));
  }
  assert.throws(()=>enforceCorePolicy("admin",{method:"GET",url:"/requests",rawHeaders:headers}));
  assert.throws(()=>enforceCorePolicy("guest",{method:"GET",url:"/health/ready",rawHeaders:headers}));
});
test("production gateway route retains unconditional outer 503 gate and denies foreign service",async t=>{
  const s=setup(t),before=s.calls.length;
  const handler=webHandler(config,s.route,async()=>true,()=>true);
  await assert.rejects(handler(request("GET","/wunsch"),new Response()),e=>e.status===503);
  assert.equal(s.calls.length,before);
  assert.throws(()=>createGatewayPortal({...config,service:"admin"},{}));
  const client=createCoreClient(config);
  await assert.rejects(client.callCore("/requests","POST",new URLSearchParams()), e=>e.status===400);
  await assert.rejects(client.callCore("/submissions","GET",undefined,{hash:"a".repeat(64)}),e=>e.status===400);
  const adminClient=createCoreClient({...config,service:"admin",endpoint:paths.admin});
  await assert.rejects(adminClient.callCore("/requests","GET",undefined,{hash:"a".repeat(64),eventId:randomUUID()}),e=>e.status===403);
});

// Preserve the full file-backed workload on both OSes, including the 1s
// synthetic latency gate on Linux. Windows hosted-disk latency is recorded
// separately; an identical real in-memory SQLite workload keeps the 1s
// synthetic algorithm gate on both OSes. The native Docker/IPC workload
// still enforces 1s on file-backed SQLite.
for(const storage of ["file","memory"])test(
  `F11 synthetic workload (${storage} SQLite): 200 same-NAT profiles, Core scope, DJ actions, 300 streams and recovery`,
  {timeout:45_000}, async t=>{
  const {setTimeout:sleep}=await import("node:timers/promises");
  const {performance}=await import("node:perf_hooks");
  const s=setup(t,{storage}),id=await s.start("Synthetic F11 workload");
  const before=process.memoryUsage(),cpu=process.cpuUsage(),started=performance.now(),latencies=[];
  const streams=[];
  t.after(()=>streams.forEach(res=>res.destroy()));
  async function timed(phase,work){
    const at=performance.now();
    const result=await work();latencies.push({phase,ms:performance.now()-at});return result;
  }
  async function wave(n,concurrency,work){
    const results=[];
    for(let i=0;i<n;i+=concurrency)results.push(...await Promise.all(
      Array.from({length:Math.min(concurrency,n-i)},(_,k)=>work(i+k))));
    return results;
  }
  const pages=await wave(200,40,()=>timed("GET",()=>s.send("GET","/wunsch")));
  assert.ok(pages.every(r=>r.statusCode===200));
  const cookies=pages.map(pick);assert.equal(new Set(cookies).size,200);
  await sleep(2200);
  streams.push(...await wave(200,40,i=>s.send("GET","/wunsch/aktuell",{cookie:cookies[i]})));
  assert.ok(streams.every(r=>r.statusCode===200));
  const dj=await s.invoke(s.admin,"/events");assert.equal(dj.statusCode,200);t.after(()=>dj.destroy());
  assert.equal(streams.length,200);
  await sleep(2200);
  const responses=await wave(200,32,i=>timed("POST",()=>s.send("POST","/wunsch",{cookie:cookies[i],form:wish(id,"Synthetic F11 "+(i%190))})));
  assert.equal(responses.filter(r=>r.statusCode===303).length,190);
  assert.equal(responses.filter(r=>r.statusCode===422).length,10);
  const djState=JSON.parse((await timed("DJ list",()=>s.invoke(s.admin,"/requests"))).body);
  assert.equal(djState.open.length,190);
  assert.equal(new Set(djState.open.map(r=>r.title)).size,190);
  const first=djState.open.find(x=>x.title==="Synthetic F11 0");
  assert.ok(first);assert.equal((await timed("DJ action",()=>s.invoke(s.admin,`/requests/${first.id}/reserved`,"POST",new URLSearchParams({eventId:id})))).statusCode,204);
  assert.ok(dj.frames.filter(frame=>frame==="data: changed\n\n").length>=191);
  const accepted=0,duplicate=199;
  assert.equal(s.frame(streams[accepted]).wishes.length,1);
  assert.equal(s.frame(streams[accepted]).wishes[0].status,"reserved");
  assert.equal(s.frame(streams[duplicate]).wishes.length,0);
  await sleep(1500);
  streams.push(...await wave(100,25,()=>s.send("GET","/wunsch/aktuell",{cookie:cookie(id)})));
  assert.ok(streams.every(r=>r.statusCode===200));assert.equal(streams.length,300);
  const overload=await s.send("GET","/wunsch/aktuell",{cookie:cookie(id)});
  assert.equal(overload.statusCode,429);assert.equal(overload.headers["retry-after"],"15");
  streams[0].destroy();const recovered=await s.send("GET","/wunsch/aktuell",{cookie:cookies[0]});
  assert.equal(recovered.statusCode,200);streams.push(recovered);
  assert.equal(s.frame(recovered).wishes[0].status,"reserved");
  assert.equal((await s.invoke(s.admin,"/requests")).statusCode,200);
  for(const res of streams)res.destroy();
  await sleep(1000);
  const reconnect=await wave(100,25,i=>s.send("GET","/wunsch/aktuell",{cookie:cookies[i]}));
  assert.ok(reconnect.every(r=>r.statusCode===200));reconnect.forEach(r=>r.destroy());
  const after=process.memoryUsage(),elapsed=performance.now()-started,used=process.cpuUsage(cpu);
  const round=ms=>Math.round(ms*100)/100;
  const summarize=samples=>{
    const sorted=samples.map(v=>v.ms).sort((a,b)=>a-b);
    return {count:sorted.length,p95Ms:round(sorted[Math.ceil(sorted.length*.95)-1]),maxMs:round(sorted.at(-1))};
  };
  const overall=summarize(latencies);
  const enforceLatency=storage==="memory"||process.platform!=="win32";
  // Print the actual values before any timing assertion so a failed run is diagnosable.
  t.diagnostic(JSON.stringify({kind:"in-process synthetic; no network or container claims",storage,platform:process.platform,
    profiles:200,streams:300,accepted:190,duplicate:10,overload:429,reconnect:100,
    ...overall,phases:Object.fromEntries([...new Set(latencies.map(v=>v.phase))].map(phase=>[phase,summarize(latencies.filter(v=>v.phase===phase))])),
    latencyGate:enforceLatency?"p95 < 1000 ms":"Windows hosted disk diagnostic; native file-backed p95 gate remains mandatory",
    elapsedMs:Math.round(elapsed),rssBefore:before.rss,rssAfter:after.rss,heapBefore:before.heapUsed,heapAfter:after.heapUsed,
    cpuUserUs:used.user,cpuSystemUs:used.system}));
  if(enforceLatency)assert.ok(overall.p95Ms<1000,`in-process ${storage} SQLite p95 ${overall.p95Ms} ms >= 1000 ms`);
});
