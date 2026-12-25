import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { TrafficBudget, trafficPolicies } from "../dist/shared/traffic-budget.mjs";
import { TransportBudget } from "../dist/shared/transport-budget.mjs";
import { SseWriter } from "../dist/shared/sse-writer.mjs";
import { fail, reply } from "../dist/shared/portal-http.mjs";

class Response extends EventEmitter{
  headers={};statusCode=0;destroyed=false;writableFinished=false;writableEnded=false;headersSent=false;writableLength=0;frames=[];blocked=false;
  setHeader(k,v){this.headers[k.toLowerCase()]=v;}
  writeHead(s,h={}){this.statusCode=s;Object.assign(this.headers,h);this.headersSent=true;return this;}
  write(data){this.frames.push(data);if(this.blocked)this.writableLength+=Buffer.byteLength(data);return !this.blocked;}
  end(body=""){this.body=body;this.writableFinished=true;this.writableEnded=true;this.emit("finish");return this;}
  destroy(){if(this.destroyed)return;this.destroyed=true;this.emit("close");return this;}
}
const hash=i=>i.toString(16).padStart(64,"0");
const nat="192.0.2.23";
const spec=(source=nat,stream=false,post=false)=>({source,stream,post});
const denied=e=>e.status===429&&Number.isInteger(e.retryAfter)&&e.retryAfter>0;
async function open(budget,source=nat,owner,post=false,stream=true){
  const res=new Response();
  try{await budget.run(res,spec(source,stream,post),lease=>{if(owner)lease.guestIdentity(owner); if(!stream)res.end();});}
  catch(e){fail(res,e);throw e;}
  return res;
}

test("gateway admits 200 and 300 same-NAT streams, independently caps source and global, recovers on close",async()=>{
  let now=0;
  const budget=new TrafficBudget(trafficPolicies.gateway,()=>now);
  const clients=[];
  for(let i=0;i<200;i++)clients.push(await open(budget,nat,hash(i)));
  assert.equal(budget.snapshot().streams,200);
  now+=2000;
  for(let i=200;i<300;i++)clients.push(await open(budget,nat,hash(i)));
  await assert.rejects(open(budget,nat,hash(300)),denied);
  for(let i=300;i<400;i++)clients.push(await open(budget,"2001:db8::1",hash(i)));
  await assert.rejects(open(budget,"2001:db8::2",hash(400)),denied);
  assert.equal(budget.snapshot().streams,400);
  clients[0].destroy();clients[0].destroy();
  clients.push(await open(budget,"::ffff:192.0.2.23",hash(401)));
  for(const res of clients)res.destroy();
  assert.equal(budget.snapshot().streams,0);
});
test("canonical IPv4/mapped and IPv6 keys share source tokens, refused rotation does not bypass global budget",async()=>{
  const policy={short:10,streams:10,all:{rate:2,burst:5},post:{rate:1,burst:2},source:{all:{rate:1,burst:2},post:{rate:1,burst:2},streams:2}};
  let now=0;const b=new TrafficBudget(policy,()=>now);
  await open(b,nat,undefined,false,false);
  await open(b,"::ffff:192.0.2.23",undefined,false,false);
  await assert.rejects(open(b,nat,undefined,false,false),denied);
  await open(b,"2001:0db8:0:0:0:0:0:1",undefined,false,false);
  await open(b,"2001:db8::1",undefined,false,false);
  await assert.rejects(open(b,"192.0.2.99",undefined,false,false),denied);
  assert.equal(b.snapshot().sources,2);
  now=1000; await open(b,"192.0.2.99",undefined,false,false);
});
test("guest identity across changing IPs limits streams and attempts, rejected attempts consume rate",async()=>{
  let now=0; const b=new TrafficBudget(trafficPolicies.gateway,()=>now);
  const id=hash(1);
  const a=await open(b,nat,id),c=await open(b,"192.0.2.24",id),d=await open(b,"2001:db8::1",id);
  await assert.rejects(open(b,"192.0.2.25",id),denied);
  assert.equal(b.snapshot().streams,3);
  c.destroy();const e=await open(b,"192.0.2.25",id);
  for(const res of [a,d,e])res.destroy();
  for(let i=0;i<5;i++)await open(b,nat,id,true,false);
  await assert.rejects(open(b,"192.0.2.25",id,true,false),e=>denied(e)&&e.retryAfter===10);
  await open(b,nat,hash(2),true,false);
  now=10_000;await open(b,nat,id,true,false);
});
test("global and shared-NAT POST buckets permit pilot burst but deny rotation until refill",async()=>{
  let now=0;const b=new TrafficBudget(trafficPolicies.gateway,()=>now);
  for(let i=0;i<210;i++)await open(b,nat,hash(i),true,false);
  await assert.rejects(open(b,nat,hash(300),true,false),denied);
  for(let i=210;i<220;i++)await open(b,"192.0.2.24",hash(i),true,false);
  await assert.rejects(open(b,"192.0.2.99",hash(400),true,false),denied);
  now=1000;await open(b,nat,hash(500),true,false);
});
test("active short work remains charged after disconnect; caps free only after work and response end",async()=>{
  const b=new TrafficBudget(trafficPolicies.gateway);
  const gate=Promise.withResolvers(),jobs=[],responses=[];
  for(let i=0;i<64;i++){
    const res=new Response();responses.push(res);
    jobs.push(b.run(res,spec(),()=>gate.promise));
  }
  assert.equal(b.snapshot().short,64);
  responses[0].destroy();
  await assert.rejects(open(b,nat,undefined,false,false),denied);
  gate.resolve();await Promise.all(jobs);
  assert.equal(b.snapshot().short,63);
  responses[1].end();assert.equal(b.snapshot().short,62);
  for(const res of responses)res.destroy();
  assert.equal(b.snapshot().short,0);
  const res=new Response();try{await b.run(res,spec(),()=>{throw new Error("synthetic");});}catch(e){fail(res,e);}
  assert.equal(b.snapshot().short,0);
});
test("bounded IP and identity maps fail closed at 4096 and recover only on expiry",async()=>{
  let now=0; const b=new TrafficBudget(trafficPolicies.gateway,()=>now);
  for(let i=0;i<4096;i++){
    now+=100;
    await open(b,"198.18."+Math.floor(i/256)+"."+(i%256),hash(i),true,false);
  }
  assert.deepEqual(b.snapshot(),{short:0,streams:0,sources:4096,identities:4096});
  await assert.rejects(open(b,"198.19.0.1",hash(4096),true,false),denied);
  await assert.rejects(open(b,"198.18.0.1",hash(4096),true,false),denied);
  now+=660_000;
  await open(b,"198.19.0.1",hash(4096),true,false);
  assert.equal(b.snapshot().sources,1);assert.equal(b.snapshot().identities,1);
});
test("Core guest and admin/health admission budgets are independent under saturation",async()=>{
  const guest=new TrafficBudget(trafficPolicies.coreGuest),admin=new TrafficBudget(trafficPolicies.coreAdmin),health=new TrafficBudget(trafficPolicies.health);
  const streams=[];
  for(let i=0;i<400;i++)streams.push(await open(guest,undefined,hash(i)));
  await assert.rejects(open(guest,undefined,hash(401)),denied);
  const dj=await open(admin);assert.equal(admin.snapshot().streams,1);
  await open(admin,undefined,undefined,true,false);
  await open(health,undefined,undefined,false,false);
  for(const res of streams)res.destroy();dj.destroy();
  assert.equal(guest.snapshot().streams,0);
});
test("429 response exposes bounded Retry-After and closes rejected HTTP connection",async()=>{
  const b=new TrafficBudget({short:1,streams:1,all:{rate:1,burst:1},post:{rate:1,burst:1}});
  await open(b,undefined,undefined,false,false);
  const res=new Response();
  try{await b.run(res,spec(),()=>assert.fail("dispatched"));}catch(e){fail(res,e);}
  assert.equal(res.statusCode,429);assert.equal(res.headers["retry-after"],"1");assert.equal(res.headers.connection,"close");
});
test("transport cap shared across two listeners; counts idle/slow sockets and releases on close",()=>{
  function fakeServer(){return Object.assign(new EventEmitter(),{setTimeout(){}});}
  function fakeSocket(){return Object.assign(new EventEmitter(),{destroyed:false,destroy(){this.destroyed=true;this.emit("close");}});}
  const budget=new TransportBudget(2),a=fakeServer(),b=fakeServer();
  budget.attach(a);budget.attach(b);
  const first=fakeSocket(),second=fakeSocket(),third=fakeSocket();
  a.emit("connection",first);b.emit("connection",second);a.emit("connection",third);
  assert.equal(budget.active,2);assert.equal(third.destroyed,true);
  first.destroy();const fourth=fakeSocket();b.emit("connection",fourth);
  assert.equal(budget.active,2);assert.equal(fourth.destroyed,false);
  second.destroy();fourth.destroy();assert.equal(budget.active,0);
});
test("SSE queue and stalled drain close only slow response, healthy response receives data",async()=>{
  const slow=new Response(),fast=new Response();
  slow.blocked=true;
  const s=new SseWriter(slow,64,15),f=new SseWriter(fast,64,15);
  assert.equal(s.write("x".repeat(32)),false);
  assert.equal(s.write("x".repeat(33)),false);assert.equal(slow.destroyed,true);
  assert.equal(f.write("data: live\n\n"),true);assert.equal(fast.destroyed,false);
  const blocked=new Response();blocked.blocked=true;const w=new SseWriter(blocked,64,15);
  w.write("x");await sleep(35);assert.equal(blocked.destroyed,true);
  const recovered=new Response();recovered.blocked=true;const r=new SseWriter(recovered,64,15);
  r.write("x");recovered.blocked=false;recovered.writableLength=0;recovered.emit("drain");
  await sleep(35);assert.equal(recovered.destroyed,false);
  assert.equal(r.write("data: recovered\n\n"),true);r.end();f.end();
});

test("TCP loopback: a non-reading SSE client is cut off, healthy HTTP stays responsive",{timeout:10_000},async t=>{
  const {createServer,request}=await import("node:http");
  const {createConnection}=await import("node:net");
  let cut;
  const outcome=Promise.withResolvers();
  const server=createServer((req,res)=>{
    if(req.url!=="/slow")return reply(res,200,"healthy");
    const writer=new SseWriter(res,64*1024,100);
    res.writeHead(200,{"content-type":"text/event-stream"});
    // Bounded synthetic payload; synchronous writes intentionally outrun the socket.
    for(let i=0;i<1024&&!res.destroyed;i++)writer.write(Buffer.alloc(16*1024));
    cut=res.destroyed;
    if(cut)outcome.resolve();
    else res.once("close",()=>outcome.resolve());
  });
  new TransportBudget(4).attach(server);
  await new Promise((ok,no)=>{server.once("error",no);server.listen(0,"127.0.0.1",ok);});
  t.after(()=>{server.closeAllConnections();server.close();});
  const port=server.address().port;
  const socket=createConnection({host:"127.0.0.1",port},()=>socket.write("GET /slow HTTP/1.1\r\nHost: localhost\r\n\r\n"));
  socket.on("error",()=>{});socket.pause();t.after(()=>socket.destroy());
  await outcome.promise;
  assert.equal(cut,true);
  const status=await new Promise((ok,no)=>{
    const req=request({hostname:"127.0.0.1",port,path:"/ok",signal:AbortSignal.timeout(2000)},res=>{
      res.resume();res.on("end",()=>ok(res.statusCode));
    });req.on("error",no);req.end();
  });
  assert.equal(status,200);
});
