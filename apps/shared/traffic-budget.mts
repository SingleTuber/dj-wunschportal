import { createHmac, randomBytes } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { ServerResponse } from "node:http";
import { HttpError } from "./portal-http.mjs";
import { normalizeIP } from "./runtime-config.mjs";

type Rate = Readonly<{ rate: number; burst: number }>;
type Policy = Readonly<{
  short: number; streams: number; all: Rate; post: Rate;
  source?: Readonly<{ all: Rate; post: Rate; streams: number }>;
  guest?: Readonly<{ streams: number; attempts: number; window: number }>;
}>;
const rate = (rate: number, burst: number): Rate => Object.freeze({rate,burst});
const guest = Object.freeze({streams:3,attempts:5,window:10_000});
export const trafficPolicies = Object.freeze({
  gateway:Object.freeze({short:64,streams:400,all:rate(100,250),post:rate(20,220),
    source:Object.freeze({all:rate(100,220),post:rate(15,210),streams:300}),guest}),
  // Only an immutable static JS response; no DB/SSE or mutations in this separately bounded budget.
  gatewayScript:Object.freeze({short:16,streams:0,all:rate(100,220),post:rate(1,1),
    source:Object.freeze({all:rate(100,200),post:rate(1,1),streams:0})}),
  admin:Object.freeze({short:16,streams:8,all:rate(20,40),post:rate(10,20),
    source:Object.freeze({all:rate(20,40),post:rate(10,20),streams:8})}),
  coreGuest:Object.freeze({short:64,streams:400,all:rate(200,500),post:rate(20,220),guest}),
  coreAdmin:Object.freeze({short:16,streams:8,all:rate(40,80),post:rate(20,40)}),
  health:Object.freeze({short:4,streams:0,all:rate(10,20),post:rate(1,1)})
} satisfies Record<string,Policy>);

type Clock = () => number;
const ttl = 600_000, maxKeys = 4096;
function limited(seconds=1): never {
  throw new HttpError(429,"Zu viele Anfragen oder Live-Verbindungen. Bitte versuche es in Kürze erneut.",seconds);
}
class Bucket {
  #tokens: number;
  #at: number;
  constructor(private readonly policy: Rate, now: number) { this.#tokens=policy.burst;this.#at=now; }
  take(now: number) {
    this.#tokens=Math.min(this.policy.burst,this.#tokens+Math.max(0,now-this.#at)*this.policy.rate/1000);
    this.#at=now;
    if(this.#tokens<1) limited(Math.max(1,Math.ceil((1-this.#tokens)/this.policy.rate)));
    this.#tokens--;
  }
}
type Source = { all:Bucket; post:Bucket; streams:number; last:number };
type Identity = { attempts:number[]; streams:number; last:number };
export type TrafficLease = { guestIdentity(hash: string): void };
type Admission = { stream:boolean; post:boolean; source?:string };

// A process-local, bounded, non-persistent limiter. Never store raw IPs or bearer values.
// A short request retains its slot until both work and HTTP response are finished;
// aborting a socket must not create free slots while asynchronous work still runs.
export class TrafficBudget {
  #all:Bucket;
  #post:Bucket;
  #sources = new Map<string,Source>();
  #identities = new Map<string,Identity>();
  #key=randomBytes(32);
  #short=0;
  #streams=0;
  #lastSweep=0;
  constructor(private readonly policy:Policy,private readonly clock:Clock=()=>performance.now()){
    this.#all=new Bucket(policy.all,clock());this.#post=new Bucket(policy.post,clock());
  }
  #privateKey(prefix:string,value:string){return createHmac("sha256",this.#key).update(prefix).update(value).digest("hex");}
  #entry<T extends {last:number;streams:number}>(map:Map<string,T>,key:string,now:number,make:()=>T):T {
    // At most 4096 entries per map; never evict a young/exhausted or active key to admit a new one.
    let entry=map.get(key);
    if(entry){entry.last=now;return entry;}
    if(map.size>=maxKeys)limited(60);
    entry=make();map.set(key,entry);return entry;
  }
  snapshot(){return {short:this.#short,streams:this.#streams,sources:this.#sources.size,identities:this.#identities.size};}
  async run(res:ServerResponse, admission:Admission, work:(lease:TrafficLease)=>Promise<void>|void):Promise<void>{
    const now=this.clock(),{stream,post}=admission;
    if(now-this.#lastSweep>=60_000){
      this.#lastSweep=now;
      for(const map of [this.#sources,this.#identities])
        for(const [key,value] of map)if(value.streams===0&&now-value.last>=ttl)map.delete(key);
    }
    this.#all.take(now);
    let source:Source|undefined;
    if(this.policy.source){
      const canonical=admission.source&&normalizeIP(admission.source);
      if(!canonical)throw new HttpError(403,"Diese Anfrage ist nicht freigegeben.");
      const p=this.policy.source;
      source=this.#entry(this.#sources,this.#privateKey("ip:",canonical),now,()=>({
        all:new Bucket(p.all,now),post:new Bucket(p.post,now),streams:0,last:now
      }));
      source.all.take(now);
      if(post)source.post.take(now);
      if(stream&&source.streams>=p.streams)limited(15);
    }
    if(post)this.#post.take(now);
    if(stream?this.#streams>=this.policy.streams:this.#short>=this.policy.short)limited(stream?15:1);
    if(res.destroyed||res.writableEnded)return;
    if(stream){this.#streams++;if(source)source.streams++;}else this.#short++;
    let identity:Identity|undefined,workDone=false,responseDone=false,released=false,claimed=false,identityStream=false;
    const release=()=>{
      if(released||!workDone||!responseDone)return;
      released=true;
      res.removeListener("finish",ended);res.removeListener("close",ended);
      if(stream){this.#streams--;if(source)source.streams--;if(identityStream&&identity)identity.streams--;}
      else this.#short--;
    };
    const ended=()=>{responseDone=true;release();};
    res.once("finish",ended);res.once("close",ended);
    try{
      await work({guestIdentity:(hash)=>{
        if(claimed||!this.policy.guest||!/^[a-f0-9]{64}$/.test(hash))throw new HttpError(400,"Ungültige Gastkennung.");
        claimed=true;
        const p=this.policy.guest,at=this.clock();
        identity=this.#entry(this.#identities,this.#privateKey("guest:",hash),at,()=>({attempts:[],streams:0,last:at}));
        if(stream){
          if(identity.streams>=p.streams)limited(15);
          identity.streams++;identityStream=true;
        }
        if(post){
          identity.attempts=identity.attempts.filter(x=>at-x<p.window);
          if(identity.attempts.length>=p.attempts)limited(Math.max(1,Math.ceil((identity.attempts[0]+p.window-at)/1000)));
          identity.attempts.push(at);
        }
      }});
    }finally{
      workDone=true;
      if(res.destroyed||res.writableFinished)responseDone=true;
      release();
    }
  }
}
