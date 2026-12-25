// Disposable CI only: actual Gateway code, Core Unix socket and SQLite,
// via a non-published loopback listener. Does not open the real web gate.
import { createServer, request } from "node:http";
import { randomUUID } from "node:crypto";
import { loadWebConfig } from "/app/dist/shared/runtime-config.mjs";
import { createCoreClient } from "/app/dist/shared/core-client.mjs";
import { createGatewayPortal } from "/app/dist/gateway/src/portal-route.mjs";
import { fail } from "/app/dist/shared/portal-http.mjs";

function check(ok) { if (!ok) throw Error("Isolated guest identity check failed."); }
let server;
try {
  const native = loadWebConfig("gateway");
  check(native.mode === "production" && native.service === "gateway" && process.getuid?.() === 10002);
  const route = createGatewayPortal({ ...native, proxyPeers:["127.0.0.1"] }, createCoreClient(native));
  server = createServer((req,res)=>{ void route(req,res).catch(e=>fail(res,e)); });
  await new Promise((ok,no)=>{server.once("error",no);server.listen(0,"127.0.0.1",ok);});
  const port = server.address().port, proof = native.proxyProof.toString("base64url");
  function send(path,{method="GET",cookie,form,override={},stream=false}={}) {
    return new Promise((resolve,reject)=>{
      const headers = { host:native.authority,"x-mwp-proxy-proof":proof,"x-mwp-client-ip":"192.0.2.23",
        ...(cookie?{cookie}:{}),...(form?{origin:native.origin,"content-type":"application/x-www-form-urlencoded"}:{}),...override };
      const req = request({hostname:"127.0.0.1",port,path,method,headers,signal:AbortSignal.timeout(8000)},res=>{
        let body="",done=false;
        const finish=()=>{if(done)return;done=true;resolve({status:res.statusCode,headers:res.headers,body});};
        res.setEncoding("utf8");
        res.on("data",c=>{body+=c;if(stream&&body.includes("\n\n")){finish();res.destroy();}});
        res.on("end",finish);res.on("error",e=>{if(!done)reject(e);});
      });
      req.on("error",reject);req.end(form?new URLSearchParams(form).toString():undefined);
    });
  }
  function guestCookie(r){
    const c=r.headers["set-cookie"]?.[0];
    check(r.status===200 && /^__Host-mwp_guest=[a-f0-9-]{36}\.[A-Za-z0-9_-]{43}; Path=\/; Secure; HttpOnly; SameSite=Lax; Max-Age=86400$/.test(c??""));
    return c.split(";")[0];
  }
  function frame(r) {
    check(r.status===200 && r.headers["content-type"]==="text/event-stream");
    const line=r.body.split("\n").find(x=>x.startsWith("data: "));
    check(!!line);return JSON.parse(line.slice(6));
  }
  const pa=await send("/wunsch"),pb=await send("/wunsch");
  const a=guestCookie(pa),b=guestCookie(pb),eventId=pa.body.match(/name="eventId" value="([a-f0-9-]{36})"/)?.[1];
  check(a!==b && !!eventId && !pa.body.includes(a.split("=")[1]));
  check(!(await send("/wunsch",{cookie:a})).headers["set-cookie"]);
  const form={eventId,title:"Synthetic Guest A",artist:"Synthetic artist"};
  const post=options=>send("/wunsch",{method:"POST",form,...options});
  check((await post({})).status===400);
  check((await post({cookie:a+"; "+a})).status===400);
  check((await post({cookie:a,override:{"x-guest-event-id":eventId}})).status===403);
  check((await post({cookie:a,override:{origin:"https://invalid.example.test"}})).status===403);
  check((await post({cookie:a,form:{...form,eventId:randomUUID()}})).status===412);
  const ra=await post({cookie:a}),rb=await post({cookie:b,form:{...form,title:"Synthetic Guest B"}});
  check(ra.status===303 && rb.status===303 && !ra.headers["set-cookie"] && !rb.headers["set-cookie"]);
  const ha=await send("/wunsch/bestaetigt",{cookie:a}),hb=await send("/wunsch/bestaetigt",{cookie:b});
  check(ha.status===200&&ha.body.includes("Synthetic Guest A")&&!ha.body.includes("Synthetic Guest B"));
  check(hb.status===200&&hb.body.includes("Synthetic Guest B")&&!hb.body.includes("Synthetic Guest A"));
  for(const [cookie,title] of [[a,"Synthetic Guest A"],[b,"Synthetic Guest B"]]){
    const f=frame(await send("/wunsch/aktuell",{cookie,stream:true}));
    check(f.eventId===eventId && f.wishes?.length===1 && f.wishes[0].title===title);
  }
  const publicState=frame(await send("/annahme/status",{cookie:a,stream:true}));
  check(publicState.eventId===eventId && !Object.hasOwn(publicState,"wishes") && !Object.hasOwn(publicState,"restriction"));
  check((await send("/liste",{cookie:a})).status===404);
  const ipc=await new Promise((resolve,reject)=>{
    const req=request({socketPath:"/ipc/guest/core.sock",path:"/submissions",headers:{"x-guest-hash":"a".repeat(64)},signal:AbortSignal.timeout(8000)},res=>{
      res.resume();res.on("end",()=>resolve(res.statusCode));
    });req.on("error",reject);req.end();
  });
  check(ipc===400);
  console.log("MWP_NATIVE_GUEST_IDENTITY=PASS (isolated synthetic loopback + IPC; fixed web gate retained)");
} catch {
  console.error("MWP_NATIVE_GUEST_IDENTITY=FAIL");
  process.exitCode=1;
} finally {
  if(server){server.closeAllConnections();server.close();}
}
