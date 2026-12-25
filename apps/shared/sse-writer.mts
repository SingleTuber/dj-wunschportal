import type { ServerResponse } from "node:http";

export const ssePolicy=Object.freeze({heartbeat:15_000,queueBytes:64*1024,drainTimeout:10_000});

// No unbounded queue outside Node. A slow stream never blocks a DB mutation or
// the delivery of updates to other clients. Both Core and relay use this policy.
export class SseWriter {
  #timer:NodeJS.Timeout|undefined;
  #closed=false;
  constructor(private readonly res:ServerResponse,private readonly queueBytes=ssePolicy.queueBytes,
    private readonly drainTimeout=ssePolicy.drainTimeout){
    res.on("drain",this.#drain);
    res.once("close",this.#close);
    res.once("finish",this.#close);
  }
  #drain=()=>{clearTimeout(this.#timer);this.#timer=undefined;};
  #close=()=>{
    if(this.#closed)return;
    this.#closed=true;this.#drain();
    this.res.removeListener("drain",this.#drain);this.res.removeListener("finish",this.#close);this.res.removeListener("close",this.#close);
  };
  destroy(){this.#close();if(!this.res.destroyed)this.res.destroy();}
  end(){if(!this.res.destroyed&&!this.res.writableEnded)this.res.end();else this.#close();}
  write(data:string|Buffer):boolean{
    if(this.#closed||this.res.destroyed||this.res.writableEnded)return false;
    const bytes=typeof data==="string"?Buffer.byteLength(data):data.byteLength;
    if(bytes+(this.res.writableLength??0)>this.queueBytes){this.destroy();return false;}
    try{
      const ready=this.res.write(data);
      if(!ready&&!this.#timer){
        this.#timer=setTimeout(()=>this.destroy(),this.drainTimeout);
        this.#timer.unref();
      }
      return ready;
    }catch{this.destroy();return false;}
  }
}
