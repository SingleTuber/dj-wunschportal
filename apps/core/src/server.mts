import type { IncomingMessage, ServerResponse } from "node:http";
import { fail, reply, MutationNotApplied } from "../../shared/portal-http.mjs";
import { enforceCorePolicy, type Scope } from "../../shared/core-policy.mjs";
import { TrafficBudget, trafficPolicies } from "../../shared/traffic-budget.mjs";
import { headerValues } from "../../shared/request-guard.mjs";
import { getHealth } from "./health.mjs";

type Portal = {
  isReady(): boolean;
  isOperational(): boolean;
  recordDatabaseError(error: unknown): void;
  route(req: IncomingMessage, res: ServerResponse): Promise<void>;
};
export function coreHandler(portal: Portal, scope: Scope, available: () => boolean) {
  const traffic=scope==="local"?undefined:new TrafficBudget(scope==="guest"?trafficPolicies.coreGuest:trafficPolicies.coreAdmin);
  const health=new TrafficBudget(trafficPolicies.health);
  const dispatch=async(req:IncomingMessage,res:ServerResponse)=>{
      if (req.method === "GET" && (req.url === "/health/live" || (scope === "local" && req.url === "/health"))) {
        return reply(res, 200, JSON.stringify(getHealth()), "application/json");
      }
      if (req.method === "GET" && req.url === "/health/ready") {
        const ready = available() && portal.isReady();
        return reply(res, ready ? 200 : 503, JSON.stringify({ service: "core", status: ready ? "ok" : "unavailable", ready }), "application/json");
      }
      if (!available() || !portal.isOperational()) {
        if (req.method === "POST") throw new MutationNotApplied();
        return reply(res, 503, "Der Core ist gerade nicht bereit.");
      }
      await portal.route(req, res);
  };
  return async(req:IncomingMessage,res:ServerResponse)=>{
    try{
      enforceCorePolicy(scope,req);
      if(!traffic)return await dispatch(req,res);
      if(req.method==="GET"&&req.url?.startsWith("/health/"))return await health.run(res,{stream:false,post:false},()=>dispatch(req,res));
      const stream=req.method==="GET"&&(req.url==="/events"||req.url==="/submissions/events");
      await traffic.run(res,{stream,post:req.method==="POST"},lease=>{
        const hash=scope==="guest"?headerValues(req.rawHeaders,"x-guest-hash")[0]:undefined;
        if(hash&&(stream||req.method==="POST"))lease.guestIdentity(hash);
        return dispatch(req,res);
      });
    } catch (error) {
      portal.recordDatabaseError(error);
      if (error instanceof MutationNotApplied && !res.headersSent) {
        res.setHeader("X-MWP-Mutation-Outcome", "not-started");
        res.setHeader("Retry-After", "1");
      }
      fail(res, error);
    }
  };
}
