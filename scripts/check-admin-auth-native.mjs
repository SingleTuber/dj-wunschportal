// Streamed into the isolated Admin container. Never included in the image or attached to the service.
// A loopback-only temporary listener exercises the real prepared auth route and IPC without
// touching the deployed HTTP gate, configuration, reverse proxy, or any external listener.
import { readFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { loadWebConfig } from "/app/dist/shared/runtime-config.mjs";
import { createCoreClient } from "/app/dist/shared/core-client.mjs";
import { createAdminPortal } from "/app/dist/admin/src/portal-route.mjs";
import { createAdminSecurity } from "/app/dist/admin/src/auth-service.mjs";
import { fail } from "/app/dist/shared/portal-http.mjs";
import { webHandler } from "/app/dist/shared/health-server.mjs";

function check(ok) { if (!ok) throw new Error("Invalid isolated admin test result."); }
const password = readFileSync(0, "utf8");
let security, server;
try {
  const native = loadWebConfig("admin");
  check(native.mode === "production" && native.service === "admin" &&
    process.getuid?.() === 10003 && /^[A-Za-z0-9_-]{43}$/.test(password));
  const core = createCoreClient(native);
  // Only for this non-published ephemeral loopback listener. The actual configured bridge
  // peer checks and fixed 503 gate are exercised separately in smoke-compose.sh.
  const testConfig = { ...native, proxyPeers:["127.0.0.1"] };
  security = createAdminSecurity(testConfig, createAdminPortal(core));
  server = createServer((req,res) => { void security.route(req,res).catch(e=>fail(res,e)); });
  await new Promise((ok,no)=>{server.once("error",no);server.listen(0,"127.0.0.1",ok);});
  const port = server.address().port;
  const proof = native.proxyProof.toString("base64url");
  function send(path, { method="GET", cookie, form, override={} }={}) {
    return new Promise((resolve,reject)=>{
      const headers = { host:native.authority, "x-mwp-proxy-proof":proof, "x-mwp-client-ip":"192.0.2.23",
        ...(cookie ? {cookie} : {}), ...(form ? {origin:native.origin,"content-type":"application/x-www-form-urlencoded"} : {}),
        ...override };
      const req = request({hostname:"127.0.0.1",port,path,method,headers,signal:AbortSignal.timeout(8000)},res=>{
        let body=""; res.setEncoding("utf8");res.on("data",c=>body+=c);
        res.on("end",()=>resolve({status:res.statusCode,headers:res.headers,body}));
        res.on("error",reject);
      });
      req.on("error",reject);req.end(form ? new URLSearchParams(form).toString() : undefined);
    });
  }
  function csrf(response) {
    const value = response.body.match(/name="csrf" value="([A-Za-z0-9_-]{43})"/)?.[1];
    check(!!value);return value;
  }
  function firstCookie(response, name) {
    const value = response.headers["set-cookie"]?.find(c=>c.startsWith(name+"="));
    check(!!value && /; Secure; HttpOnly; SameSite=Strict/.test(value) && /; Path=\//.test(value));
    return value.split(";")[0];
  }
  async function login() {
    const pre = await send("/login");check(pre.status===200);
    const challenge = firstCookie(pre,"__Host-mwp_login");
    const result = await send("/login",{method:"POST",cookie:challenge,form:{name:"synthetic-ci",password,csrf:csrf(pre)}});
    check(result.status===303 && result.headers.location==="/");
    return firstCookie(result,"__Host-mwp_admin");
  }
  check((await send("/",{override:{"x-mwp-proxy-proof":"invalid"}})).status===403);
  check((await send("/liste")).status===401);
  check((await send("/")).status===303);
  const pre = await send("/login"), challenge=firstCookie(pre,"__Host-mwp_login");
  check((await send("/login",{method:"POST",cookie:challenge,form:{name:"synthetic-ci",password:"synthetic-wrong-password",csrf:csrf(pre)}})).status===401);
  const cookie = await login();
  let view = await send("/",{cookie});check(view.status===200);
  check((await send("/veranstaltung/starten",{method:"POST",cookie,form:{name:"synthetic-auth-native"}})).status===403);
  check((await send("/veranstaltung/starten",{method:"POST",cookie,form:{name:"synthetic-auth-native",csrf:csrf(view)}})).status===303);
  const event = JSON.parse(await core.callCore("/requests")).event;
  check(event?.name==="synthetic-auth-native");
  view=await send("/",{cookie});check(view.status===200 && view.body.includes("synthetic-auth-native"));
  // Actual streamed HTTP -> Admin relay -> Unix-socket Core; logout revokes the response.
  let streamReq, streamRes;
  const closed = Promise.withResolvers();
  await new Promise((ok,no)=>{
    streamReq = request({hostname:"127.0.0.1",port,path:"/ereignisse",headers:{
      host:native.authority,"x-mwp-proxy-proof":proof,"x-mwp-client-ip":"192.0.2.23",cookie
    }},res=>{
      streamRes=res;
      if(res.statusCode!==200 || res.headers["content-type"]!=="text/event-stream"){no(Error("stream"));res.destroy();return;}
      res.once("data",()=>ok());
      res.once("close",()=>closed.resolve());
      res.on("error",()=>closed.resolve());
    });
    streamReq.on("error",e=>{closed.resolve();no(e);});streamReq.setTimeout(8000,()=>streamReq.destroy());streamReq.end();
  });
  check(!!streamRes && !streamRes.destroyed);
  const logout=await send("/logout",{method:"POST",cookie,form:{csrf:csrf(view)}});
  check(logout.status===303 && logout.headers.location==="/login");
  await Promise.race([closed.promise,new Promise((_,no)=>{const timeout=setTimeout(()=>no(Error("revocation timeout")),3000);timeout.unref();})]);
  streamRes?.destroy();streamReq?.destroy();
  check((await send("/liste",{cookie})).status===401);
  // Recreating the auth state invalidates an existing session without altering Core.
  const current=await login();
  security.close();
  security=createAdminSecurity(testConfig,createAdminPortal(core));
  check((await send("/liste",{cookie:current})).status===401);
  // Independent regression of the real web gate (even a fully wired auth route cannot dispatch).
  const gate=webHandler(testConfig,security.route,async()=>true,()=>true);
  let denied=false;
  try { await gate({method:"GET",url:"/",socket:{remoteAddress:"127.0.0.1"},rawHeaders:[
    "host",native.authority,"x-mwp-proxy-proof",proof,"x-mwp-client-ip","192.0.2.23"]},{ }); }
  catch(e){denied=e?.status===503;}
  check(denied);
  await core.callCore("/event/end","POST",new URLSearchParams({eventId:event.id,confirm:"yes"}));
  console.log("MWP_NATIVE_ADMIN_AUTH=PASS (isolated synthetic loopback + IPC; fixed web gate retained)");
} catch {
  console.error("MWP_NATIVE_ADMIN_AUTH=FAIL");
  process.exitCode=1;
} finally {
  security?.close();
  if(server){server.closeAllConnections();server.close();}
}
