import api from "@/lib/api-client";
import platformApi from "@/lib/platform-client";
import {
  ICollabToken,
  ISetupWorkspace,
} from "@/features/auth/types/auth.types";
import { IWorkspace } from "@/features/workspace/types/workspace.types.ts";
import { isNativeAuthEnabled } from "@/features/auth-native/lib/auth-mode.ts";
import { clearPlatformAdminSeen } from "@/features/admin-entry/use-platform-admin-context";
import { bumpIdentityEpoch } from "@/features/identity-reconcile/identity-epoch.ts";

// NOTE: password login AND the password-lifecycle ops (change/forgot/reset-password, verify-token) were
// REMOVED — the platform is passwordless (magic link + OTP, issue #4), so there is no user password to
// change/forget/reset, and those Docmost-native `/api/auth/*` routes are ALB-blocked in prod anyway
// (403; infra/terraform/locals.tf `docmost_auth_deny_paths`). The passwordless flow
// (features/public/hooks/use-passwordless.ts) reuses openDocmostSession() + logout() below.
// `setupWorkspace` (`/api/auth/setup`) is kept for the operator/first-run bring-up path.

// After a passwordless sign-in, exchange the platform session for a Docmost session: the platform BFF
// provisions/looks up the Docmost shadow user, performs a server-to-server Docmost login, and relays
// Docmost's native `authToken` cookie to the browser. Without this, every Docmost `/api/*` call 401s
// even after a successful platform login (the platform and Docmost sign with separate keys).
export async function openDocmostSession(): Promise<void> {
  await platformApi.post("/bff/docmost/session");
}

export async function logout(): Promise<void> {
  // Drop the advisory platform-admin hint so a signed-out browser never shows the re-auth affordance.
  clearPlatformAdminSeen();
  if (isNativeAuthEnabled()) {
    // Native (standalone) mode: there is no platform session — only Docmost's `authToken`. Clearing the
    // platform session would hit a service that isn't running. End just the Docmost session.
    await api.post<void>("/auth/logout");
    bumpIdentityEpoch(); // CCC (wiki-v2 #125): the identity changed; same-origin tabs reload
    return;
  }
  // Remote/integrated mode: end BOTH sessions — the platform session (primary identity,
  // `__Host-wiki_session`) and the relayed Docmost session (`authToken`). Both are same-origin and
  // ALB-allowed. allSettled so one failing (e.g. an already-expired cookie) never blocks the other.
  const results = await Promise.allSettled([
    platformApi.post("/auth/logout"),
    api.post<void>("/auth/logout"),
  ]);
  // CCC (wiki-v2 #867): a sign-out is done only when BOTH sessions ended. If either request failed (no answer, e.g.
  // offline, or a non-401 error), the browser may still be signed in: a live wiki token keeps working, and a live
  // platform session re-mints one on the next 401. Say so: the caller then keeps this user's local copies and
  // reloads, which shows the real state (#917), instead of deleting copies and reporting a sign-out that the next
  // person at a shared browser would walk into. A 401 means that session had already ended.
  // CCC (wiki-v2 #125): once the PLATFORM session has ended, the identity other same-origin tabs (the admin console)
  // run as has changed, even if the wiki leg failed and this throws; tell them so they reload.
  if (endedSession(results[0])) bumpIdentityEpoch();
  if (!results.every(endedSession)) throw new Error("sign-out did not end both sessions");
}

/** CCC (wiki-v2 #867): a logout request that ended its session: answered 2xx, or 401 (it had already ended). */
function endedSession(result: PromiseSettledResult<unknown>): boolean {
  if (result.status === "fulfilled") return true;
  return (result.reason as { response?: { status?: unknown } } | null)?.response?.status === 401;
}

export async function setupWorkspace(
  data: ISetupWorkspace,
): Promise<IWorkspace> {
  const req = await api.post<IWorkspace>("/auth/setup", data);
  return req.data;
}

export async function getCollabToken(): Promise<ICollabToken> {
  const req = await api.post<ICollabToken>("/auth/collab-token");
  return req.data;
}

