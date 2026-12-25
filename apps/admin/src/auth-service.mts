import { paths, type WebConfig } from "../../shared/runtime-config.mjs";
import { createAccountVerifier, loadCredentials } from "./auth-credentials.mjs";
import { createAdminAuthRoute, type AdminRoute } from "./auth-route.mjs";
import { ChallengeStore, LoginGate, SessionStore } from "./auth-state.mjs";

export function createAdminSecurity(config: WebConfig, portal: AdminRoute): {route: AdminRoute; close: () => void} {
  if (config.service !== "admin") throw new Error("Admin security configuration required.");
  if (config.mode === "local") return { route: portal, close: () => {} };
  // Fail before any listener starts if the exact production credential mount is invalid.
  // No env-based bypass, alternative path or test credential is accepted.
  const accounts = loadCredentials(paths.credentials);
  const challenges = new ChallengeStore(), sessions = new SessionStore();
  const login = new LoginGate(createAccountVerifier(accounts));
  const route = createAdminAuthRoute(config, portal, challenges, sessions, login);
  return { route, close: () => { challenges.clear(); sessions.close(); } };
}
