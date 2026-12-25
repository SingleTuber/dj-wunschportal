import type { Server } from "node:http";
import type { Socket } from "node:net";

// Share the cap across all v4/v6 listeners in one service. Core scopes instantiate
// independent guards. Count accepted sockets including slow headers and keep-alive.
export class TransportBudget {
  #sockets = new Set<Socket>();
  constructor(private readonly cap:number){}
  attach(server:Server){
    server.maxConnections=this.cap;
    server.maxRequestsPerSocket=256;
    server.on("connection",(socket:Socket)=>{
      if(this.#sockets.size>=this.cap){socket.destroy();return;}
      this.#sockets.add(socket);
      socket.once("close",()=>this.#sockets.delete(socket));
    });
    // 15-second SSE heartbeats maintain healthy idle streams; stalled connections are bounded.
    server.setTimeout(30_000,socket=>socket.destroy());
    server.on("checkContinue",(_req,res)=>{res.writeHead(417,{"Connection":"close"}).end();});
    server.on("checkExpectation",(_req,res)=>{res.writeHead(417,{"Connection":"close"}).end();});
  }
  get active(){return this.#sockets.size;}
}
