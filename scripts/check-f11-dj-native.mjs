// Disposable CI only. Real admin credential loader, auth route, CSRF and IPC during guest load.
import { readFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { loadWebConfig } from "/app/dist/shared/runtime-config.mjs";
import { createCoreClient } from "/app/dist/shared/core-client.mjs";
import { createAdminPortal } from "/app/dist/admin/src/portal-route.mjs";
import { createAdminSecurity } from "/app/dist/admin/src/auth-service.mjs";
import { TransportBudget } from "/app/dist/shared/transport-budget.mjs";
import { fail } from "/app/dist/shared/portal-http.mjs";
function check(ok){if(!ok)throw Error("F11 DJ check failed");}
let server,security,stream;
try{
  const password=readFileSync(0,"utf8"),native=loadWebConfig("admin");
  check(native.mode==="production"&&process.getuid?.()===10003&&/^[A-Za-z0-9_-]{43}$/.test(password));
  const core=createCoreClient(native);
  security=createAdminSecurity({...native,proxyPeers:["127.0.0.1"]},createAdminPortal(core));
  server=createServer((req,res)=>{void security.route(req,res).catch(e=>fail(res,e));});
  new TransportBudget(64).attach(server);
  await new Promise((ok,no)=>{server.once("error",no);server.listen(0,"127.0.0.1",ok);});
  const port=server.address().port, proof=native.proxyProof.toString("base64url");
  function send(path,{cookie,form,events=false}={}){
    return new Promise((resolve,reject)=>{
      const headers={host:native.authority,"x-mwp-proxy-proof":proof,"x-mwp-client-ip":"192.0.2.25",
        ...(cookie?{cookie}:{}),...(form?{origin:native.origin,"content-type":"application/x-www-form-urlencoded"}:{})};
      const req=request({hostname:"127.0.0.1",port,path,method:form?"POST":"GET",headers,signal:AbortSignal.timeout(8000)},res=>{
        let body="";res.setEncoding("utf8");
        if(events&&res.statusCode===200){
          stream=res;res.on("data",c=>{body+=c;if(body.includes("data: ready\n\n"))resolve({status:200,body});});
        }else{
          res.on("data",c=>body+=c);res.on("end",()=>resolve({status:res.statusCode,headers:res.headers,body}));
        }
        res.on("error",reject);
      });
      req.on("error",reject);req.end(form?new URLSearchParams(form).toString():undefined);
    });
  }
  const csrf=r=>r.body.match(/name="csrf" value="([A-Za-z0-9_-]{43})"/)?.[1];
  const cookie=(r,name)=>r.headers["set-cookie"]?.find(c=>c.startsWith(name+"="))?.split(";")[0];
  const pre=await send("/login");check(pre.status===200&&!!csrf(pre));
  const logged=await send("/login",{cookie:cookie(pre,"__Host-mwp_login"),form:{name:"synthetic-ci",password,csrf:csrf(pre)}});
  const auth=cookie(logged,"__Host-mwp_admin");check(logged.status===303&&!!auth);
  const page=await send("/",{cookie:auth});check(page.status===200&&!!csrf(page));
  check((await send("/ereignisse",{cookie:auth,events:true})).status===200);
  const list=JSON.parse(await core.callCore("/requests"));
  const synthetic=list.open.filter(w=>/^Synthetic native F11 \d+$/.test(w.title));
  check(synthetic.length===190&&new Set(synthetic.map(w=>w.title)).size===190);
  const target=synthetic.find(w=>w.title==="Synthetic native F11 0");check(!!target);
  const at=performance.now();
  const action=await send("/wuensche/"+target.id+"/vormerken",{cookie:auth,form:{eventId:list.event.id,csrf:csrf(page)}});
  check(action.status===303&&performance.now()-at<1000);
  const updated=JSON.parse(await core.callCore("/requests"));
  check(updated.open.some(w=>w.id===target.id&&w.status==="reserved"));
  console.log("MWP_NATIVE_F11_DJ_UNDER_LOAD=PASS");
}catch{console.error("MWP_NATIVE_F11_DJ_UNDER_LOAD=FAIL");process.exitCode=1;}
finally{stream?.destroy();security?.close();if(server){server.closeAllConnections();server.close();}}
