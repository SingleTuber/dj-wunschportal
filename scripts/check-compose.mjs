// Validate the fully rendered Compose model, not the unexpanded YAML.
// No host changes; never echo configuration values, paths or credentials.
import { readFileSync, lstatSync, realpathSync } from "node:fs";
import { posix } from "node:path";
const {dirname,isAbsolute,normalize,sep}=posix;
import { isIP, BlockList } from "node:net";
import { pathToFileURL } from "node:url";
import { loadCoreConfig, parseWebConfig, normalizeIP } from "../dist/shared/runtime-config.mjs";

const exact = (a,b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
const check = (v, label) => { if (!v) throw Error("Unsafe Compose configuration: " + label); };
const ids = {core:"10001:10001", gateway:"10002:10002", admin:"10003:10003"};
const groups = {core:["11001","11002"],gateway:["11001"],admin:["11002"]};
const mounts = {
  core:{"/ipc/guest":["guest-ipc",false],"/ipc/admin":["admin-ipc",false],"/ipc/lock":["lock",false],"/data":["data",false]},
  gateway:{"/ipc/guest":["guest-ipc",true],"/run/mwp-secrets/proxy":["guest-proof",true]},
  admin:{"/ipc/admin":["admin-ipc",true],"/run/mwp-secrets/proxy":["admin-proof",true],"/run/mwp-secrets/credentials":["credentials",true]}
};
const commonKeys = ["restart","cap_drop","cpus","command","entrypoint","environment","group_add","init","logging","mem_limit","pids_limit","platform","read_only","security_opt","stop_grace_period","ulimits","user","volumes","build","healthcheck"];
const envKeys = {
  core:["MWP_MODE","MWP_CORE_GUEST_SOCKET","MWP_CORE_ADMIN_SOCKET","MWP_DB_PATH"],
  gateway:["MWP_MODE","MWP_GATEWAY_PORT","MWP_CORE_GUEST_SOCKET","MWP_LISTEN_ADDRESSES","MWP_TRUSTED_PROXY_PEERS","MWP_PUBLIC_GUEST_ORIGIN","MWP_ADMIN_ORIGIN","MWP_PROXY_SECRET_FILE","MWP_HEALTH_PORT"],
  admin:["MWP_MODE","MWP_ADMIN_PORT","MWP_CORE_ADMIN_SOCKET","MWP_LISTEN_ADDRESSES","MWP_TRUSTED_PROXY_PEERS","MWP_PUBLIC_GUEST_ORIGIN","MWP_ADMIN_ORIGIN","MWP_PROXY_SECRET_FILE","MWP_ADMIN_CREDENTIAL_FILE","MWP_HEALTH_PORT"]
};
const roleModes = {"guest-ipc":[10001,11001,0o2750],"admin-ipc":[10001,11002,0o2750],lock:[10001,10001,0o700],data:[10001,10001,0o700],"guest-proof":[0,10002,0o440],"admin-proof":[0,10003,0o440],credentials:[0,10003,0o440]};

function checkHostSources(sources) {
  check(process.platform==="linux","host platform");
  const inodes=new Set();
  for(const [role,p] of sources) {
    const stat=lstatSync(p), [uid,gid,mode]=roleModes[role];
    const dir=role.endsWith("ipc")||role==="lock"||role==="data";
    check(realpathSync(p)===p && (dir?stat.isDirectory():stat.isFile()&&stat.nlink===1)
      && stat.uid===uid && stat.gid===gid && (stat.mode&0o7777)===mode,"host source "+role);
    const inode=stat.dev+":"+stat.ino;
    check(!inodes.has(inode),"host source inode separation");inodes.add(inode);
    for(let parent=dirname(p);;parent=dirname(parent)){
      const s=lstatSync(parent);
      check(s.isDirectory()&&s.uid===0&&(s.mode&0o022)===0,"root-controlled source parents");
      if(parent===sep)break;
    }
  }
}

export function verifyCompose(model,{host=false,candidate}={}) {
  check(exact(Object.keys(model.services??{}),Object.keys(ids)),"service set");
  check(exact(Object.keys(model.networks??{}),["guest","dj"]),"network set");
  check(Object.keys(model).every(k=>["name","services","networks","x-health","x-runtime"].includes(k)),"unexpected top-level resource");
  const sources=new Map(),webConfigs={};
  for(const [name,s] of Object.entries(model.services)){
    const allowed=[...commonKeys,...(candidate?["image","pull_policy"]:[]),...(name==="core"?["network_mode"]:["networks","depends_on"])];
    check(Object.keys(s).every(k=>allowed.includes(k)),"service options "+name);
    if(candidate)check(/^[0-9a-f]{40}$/.test(candidate)&&s.image==="mwp-ci-candidate-"+name+":"+candidate&&s.pull_policy==="never","candidate image "+name);
    check(s.ulimits?.nofile?.soft===4096&&s.ulimits?.nofile?.hard===4096&&Object.keys(s.ulimits).length===1,"nofile "+name);
    check(s.user===ids[name]&&exact((s.group_add??[]).map(String),groups[name]),"identity "+name);
    check(s.platform==="linux/amd64"&&s.read_only===true&&s.init===true&&exact(s.cap_drop??[],["ALL"])&&exact(s.security_opt??[],["no-new-privileges:true"]),"isolation "+name);
    check(s.restart==="unless-stopped"&&String(s.stop_grace_period)==="30s"&&Number(s.mem_limit)===536870912&&Number(s.pids_limit)===64&&Number(s.cpus)===(name==="core"?1.5:1),"resources "+name);
    check(s.command==null&&s.entrypoint==null&&s.build?.target===name&&s.build?.dockerfile==="Dockerfile"&&Object.keys(s.build).every(k=>["context","dockerfile","target"].includes(k)),"build "+name);
    check(s.logging?.driver==="local"&&s.logging.options?.["max-size"]==="10m"&&s.logging.options?.["max-file"]==="3","logging "+name);
    check(s.healthcheck?.test?.join(" ")==="CMD node /app/scripts/healthcheck.mjs "+name+" ready"&&s.healthcheck.interval==="15s"&&s.healthcheck.timeout==="3s"&&s.healthcheck.retries===3&&s.healthcheck.start_period==="30s","health "+name);
    check(s.environment?.MWP_MODE==="production"&&exact(Object.keys(s.environment),envKeys[name]),"environment "+name);
    if(name==="core") {
      check(s.network_mode==="none","Core network none");
      check(loadCoreConfig(s.environment).mode==="production","Core configuration");
    } else {
      const net=name==="gateway"?"guest":"dj";
      check(exact(Object.keys(s.networks??{}),[net])&&Object.keys(s.networks[net]).every(k=>["ipv4_address","ipv6_address"].includes(k)),"network membership "+name);
      check(exact(Object.keys(s.depends_on??{}),["core"])&&s.depends_on.core.condition==="service_healthy"&&s.depends_on.core.required!==false,"startup ordering "+name);
      webConfigs[name]=parseWebConfig(name,s.environment,()=>Buffer.alloc(32));
    }
    const expected=mounts[name],vols=s.volumes??[];
    check(exact(vols.map(v=>v.target),Object.keys(expected)),"mount targets "+name);
    for(const v of vols){
      const [role,ro]=expected[v.target],p=v.source;
      check(v.type==="bind"&&Boolean(v.read_only)===ro&&v.bind?.create_host_path===false&&Object.keys(v).every(k=>["type","source","target","read_only","bind"].includes(k))&&Object.keys(v.bind).every(k=>k==="create_host_path"),"mount options "+name);
      check(typeof p==="string"&&isAbsolute(p)&&normalize(p)===p&&p!=="/"&&!p.endsWith("/")&&!/[\x00-\x1f]/.test(p)&&!p.includes("docker.sock"),"source path "+role);
      if(sources.has(role))check(sources.get(role)===p,"shared IPC source "+role);
      else sources.set(role,p);
    }
  }
  for(const [a,p] of sources)for(const [b,q] of sources)if(a!==b)check(p!==q&&!p.startsWith(q+"/")&&!q.startsWith(p+"/"),"mount source separation");
  const ranges=[];
  for(const [key,n] of Object.entries(model.networks)){
    check(n.driver==="bridge"&&n.internal===true&&n.enable_ipv6===true&&Object.keys(n).every(k=>["name","driver","internal","enable_ipv6","enable_ipv4","ipam"].includes(k))&&n.enable_ipv4!==false,"network options "+key);
    check(n.name===model.name+"_"+key,"project-owned network");
    const name=key==="guest"?"gateway":"admin",config=webConfigs[name],addresses=model.services[name].networks[key];
    check(config.mode==="production"&&config.bindAddresses.includes(normalizeIP(addresses.ipv4_address))&&config.bindAddresses.includes(normalizeIP(addresses.ipv6_address))&&isIP(addresses.ipv4_address)===4&&isIP(addresses.ipv6_address)===6,"listener/address alignment");
    const ipam=n.ipam?.config??[];
    check(ipam.length===2&&Object.keys(n.ipam).every(k=>k==="config"),"IPAM size");
    const families=[];
    for(const item of ipam){
      check(Object.keys(item).every(k=>["subnet","gateway"].includes(k)),"IPAM options");
      const [base,prefix,...rest]=String(item.subnet).split("/"),family=isIP(base),bits=Number(prefix),kind=family===4?"ipv4":"ipv6";
      check(rest.length===0&&[4,6].includes(family)&&/^\d+$/.test(prefix)&&bits>0&&bits<(family===4?32:128),"IPAM CIDR");
      const privateRanges=new BlockList();
      if(family===4){privateRanges.addSubnet("10.0.0.0",8);privateRanges.addSubnet("172.16.0.0",12);privateRanges.addSubnet("192.168.0.0",16);}
      else privateRanges.addSubnet("fc00::",7,"ipv6");
      // Require the whole subnet to fall within a single private/ULA block.
      const min=family===6?7:base.startsWith("10.")?8:base.startsWith("172.")?12:16;
      check(bits>=min&&privateRanges.check(base,kind),"private IPAM");
      const block=new BlockList();block.addSubnet(base,bits,kind);
      const peer=normalizeIP(item.gateway),listener=normalizeIP(family===4?addresses.ipv4_address:addresses.ipv6_address);
      check(isIP(item.gateway)===family&&config.proxyPeers.includes(peer)&&block.check(peer,kind)&&block.check(listener,kind)&&peer!==listener,"bridge peer/address alignment");
      for(const r of ranges)if(r.family===family)check(!r.block.check(base,kind)&&!block.check(r.base,kind),"nonoverlapping networks");
      ranges.push({family,base,block});families.push(family);
    }
    check(exact(families,[4,6]),"dual-stack IPAM");
  }
  check(webConfigs.gateway.guestOrigin===webConfigs.admin.guestOrigin&&webConfigs.gateway.origin!==webConfigs.admin.origin&&model.services.gateway.environment.MWP_ADMIN_ORIGIN===model.services.admin.environment.MWP_ADMIN_ORIGIN,"common origins");
  if(host)checkHostSources(sources);
}
if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  try{
    const args=process.argv.slice(2);
    check(args.length===0||JSON.stringify(args)===JSON.stringify(["--host"])||(args.length===3&&args[0]==="--host"&&args[1]==="--candidate"&&/^[0-9a-f]{40}$/.test(args[2])),"arguments");
    verifyCompose(JSON.parse(readFileSync(0,"utf8")),{host:process.argv.includes("--host"),candidate:args[2]});
    console.log("MWP_COMPOSE_PREFLIGHT=PASS");
  }catch{console.error("MWP_COMPOSE_PREFLIGHT=FAIL (configuration or filesystem policy)");process.exitCode=1;}
}
