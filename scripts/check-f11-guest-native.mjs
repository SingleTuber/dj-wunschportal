// Disposable CI only, inside synthetic gateway container. No exposed gate or external load target.
import { createServer, request } from "node:http";
import { randomBytes } from "node:crypto";
import { readdirSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { loadWebConfig } from "/app/dist/shared/runtime-config.mjs";
import { createCoreClient } from "/app/dist/shared/core-client.mjs";
import { createGatewayPortal } from "/app/dist/gateway/src/portal-route.mjs";
import { TransportBudget } from "/app/dist/shared/transport-budget.mjs";
import { fail } from "/app/dist/shared/portal-http.mjs";
function check(ok){if(!ok)throw Error("F11 native check failed");}
let server;const live=new Set();
try{
  const config=loadWebConfig("gateway");
  check(config.mode==="production"&&process.getuid?.()===10002);
  const route=createGatewayPortal({...config,proxyPeers:["127.0.0.1"]},createCoreClient(config));
  server=createServer({headersTimeout:10000,requestTimeout:15000,maxHeaderSize:16384,connectionsCheckingInterval:1000},
    (req,res)=>{void route(req,res).catch(e=>fail(res,e));});
  new TransportBudget(560).attach(server);
  await new Promise((ok,no)=>{server.once("error",no);server.listen(0,"127.0.0.1",ok);});
  const port=server.address().port, proof=config.proxyProof.toString("base64url"),start=performance.now(),cpu=process.cpuUsage();
  const metrics=()=>({rss:process.memoryUsage().rss,heap:process.memoryUsage().heapUsed,fd:readdirSync("/proc/self/fd").length});
  const baseline=metrics(),timings=[];
  function send(path,{cookie,form,stream=false,ipc=false,owner}={}){
    return new Promise((resolve,reject)=>{
      const headers=ipc?{ "x-guest-hash":owner.hash,"x-guest-event-id":owner.eventId }:{
        host:config.authority,"x-mwp-proxy-proof":proof,"x-mwp-client-ip":"192.0.2.23",
        ...(cookie?{cookie}:{}),...(form?{origin:config.origin,"content-type":"application/x-www-form-urlencoded"}:{})
      };
      let done=false;const finish=(v)=>{if(!done){done=true;clearTimeout(timer);resolve(v);}};
      const req=request({...(ipc?{socketPath:"/ipc/guest/core.sock"}:{hostname:"127.0.0.1",port}),
        agent:false,path,method:form?"POST":"GET",headers},res=>{
        res.setEncoding("utf8");let data="";
        if(stream&&res.statusCode===200){
          const entry={status:200,last:null,heartbeats:0,closed:false,close:()=>{res.destroy();req.destroy();}};
          live.add(entry);
          res.on("data",chunk=>{
            data+=chunk;
            if(data.length>131072){entry.close();return;}
            for(let at;(at=data.indexOf("\n\n"))>=0;){
              const frame=data.slice(0,at);data=data.slice(at+2);
              if(frame.startsWith(":"))entry.heartbeats++;
              else if(frame.startsWith("data: ")){
                try{entry.last=JSON.parse(frame.slice(6));}catch{entry.close();return;}
                finish(entry);
              }
            }
          });
          res.on("close",()=>{entry.closed=true;live.delete(entry);if(!done){clearTimeout(timer);reject(Error("stream closed"));}});
          res.on("error",()=>{entry.close();});
        }else{
          res.on("data",c=>data+=c);
          res.on("end",()=>finish({status:res.statusCode,headers:res.headers,body:data}));
          res.on("error",e=>{if(!done){clearTimeout(timer);reject(e);}});
        }
      });
      const timer=setTimeout(()=>{req.destroy();if(!done)reject(Error("request timeout"));},8000);timer.unref();
      req.on("error",e=>{if(!done){clearTimeout(timer);reject(e);}});
      req.end(form?new URLSearchParams(form).toString():undefined);
    });
  }
  async function wave(n,concurrency,work){const r=[];for(let i=0;i<n;i+=concurrency)r.push(...await Promise.all(
    Array.from({length:Math.min(concurrency,n-i)},(_,k)=>work(i+k))));return r;}
  async function timed(work){const t=performance.now(),r=await work();timings.push(performance.now()-t);return r;}
  // Full initial arrival including the JavaScript and first SSE state in a paced 2s wave.
  const pages=[],cookies=[],streams=[];let eventId;
  const arrival=performance.now();
  for(let i=0;i<200;i+=10){
    await sleep(Math.max(0,arrival+i*10-performance.now()));
    await Promise.all(Array.from({length:10},(_,k)=>(async()=>{
      const index=i+k,page=await timed(()=>send("/wunsch"));check(page.status===200&&page.body.includes("Seite manuell aktualisieren"));
      pages[index]=page;
      const id=page.body.match(/name="eventId" value="([a-f0-9-]{36})"/)?.[1];if(!eventId)eventId=id;check(id===eventId);
      const cookie=page.headers["set-cookie"]?.[0]?.split(";")[0];check(cookie?.startsWith("__Host-mwp_guest="));cookies[index]=cookie;
      check((await send("/annahme.js",{cookie})).status===200);
      const stream=await send("/wunsch/aktuell",{cookie,stream:true});check(stream.status===200&&stream.last?.eventId===eventId);streams[index]=stream;
    })()));
  }
  check(!!eventId&&new Set(cookies).size===200&&streams.length===200);
  console.log("MWP_NATIVE_R05_ARRIVAL="+JSON.stringify({html:pages.length,js:cookies.length,sse:streams.length,elapsedMs:Math.round(performance.now()-arrival)}));
  await sleep(2200);
  const submitted=await wave(200,24,i=>timed(()=>send("/wunsch",{cookie:cookies[i],form:{
    eventId,title:"Synthetic native F11 "+(i%190),artist:"Synthetic native artist"
  }})));
  check(submitted.filter(r=>r.status===303).length===190&&submitted.filter(r=>r.status===422).length===10);
  await sleep(2300);
  const successful=submitted.map((r,i)=>({r,i})).filter(({r})=>r.status===303);
  const confirmed=await wave(successful.length,24,k=>send(successful[k].r.headers.location,{cookie:cookies[successful[k].i]}));
  check(confirmed.every(r=>r.status===200&&r.body.includes("Deine Musikwünsche")));
  console.log("MWP_NATIVE_R05_CONFIRMED="+confirmed.length);
  await sleep(2300);
  function fresh(){return "__Host-mwp_guest="+eventId+"."+randomBytes(32).toString("base64url");}
  streams.push(...await wave(100,24,()=>send("/wunsch/aktuell",{cookie:fresh(),stream:true})));
  check(streams.every(s=>s.status===200&&!s.closed)&&streams.length===300);
  const denied=await send("/wunsch/aktuell",{cookie:fresh(),stream:true});
  check(denied.status===429&&denied.headers["retry-after"]==="15");
  const direct=await wave(100,24,()=>send("/submissions/events",{ipc:true,stream:true,owner:{hash:randomBytes(32).toString("hex"),eventId}}));
  check(direct.every(s=>s.status===200&&!s.closed));
  const coreDenied=await send("/submissions/events",{ipc:true,stream:true,owner:{hash:randomBytes(32).toString("hex"),eventId}});
  check(coreDenied.status===429&&coreDenied.headers["retry-after"]==="15");
  const peak=metrics();
  console.log("MWP_NATIVE_F11_DJ_WINDOW=OPEN");
  // The host-side smoke performs a real authenticated DJ action while all 400 Core streams are open.
  // Wait for that change through the original private stream; no polling or mutating replay.
  const deadline=performance.now()+30_000;
  while(performance.now()<deadline&&!streams[0].last?.wishes?.some(w=>w.title==="Synthetic native F11 0"&&w.status==="reserved"))await sleep(100);
  check(streams[0].last?.wishes?.some(w=>w.title==="Synthetic native F11 0"&&w.status==="reserved"));
  check(streams.every(s=>!s.closed)&&direct.every(s=>!s.closed));
  // Observe actual heartbeat, allowing one full 15 s interval; then reclaim sockets.
  const hbDeadline=performance.now()+17_000;
  while(performance.now()<hbDeadline&&!streams[0].heartbeats)await sleep(100);
  check(streams[0].heartbeats>0);
  for(const entry of [...live])entry.close();
  await sleep(1500);
  const reconnect=await wave(100,24,i=>send("/wunsch/aktuell",{cookie:cookies[i],stream:true}));
  check(reconnect.every(s=>s.status===200&&!s.closed));
  reconnect.forEach(s=>s.close());await sleep(1000);
  const after=metrics(),used=process.cpuUsage(cpu);
  timings.sort((a,b)=>a-b);const p95=timings[Math.ceil(timings.length*.95)-1];
  check(p95<1000&&live.size===0&&after.fd<=baseline.fd+16);
  console.log("MWP_NATIVE_F11_LOAD_METRICS="+JSON.stringify({profiles:200,gatewayStreams:300,coreGuestStreams:400,
    accepted:190,duplicate:10,reconnected:100,p95Ms:Math.round(p95*100)/100,elapsedMs:Math.round(performance.now()-start),
    measurementScope:"test client and isolated gateway listener process",baseline,peak,after,cpuUserUs:used.user,cpuSystemUs:used.system}));
  console.log("MWP_NATIVE_F11_GUEST_LOAD=PASS");
}catch{console.error("MWP_NATIVE_F11_GUEST_LOAD=FAIL");process.exitCode=1;}
finally{for(const entry of live)entry.close();if(server){server.closeAllConnections();server.close();}}
