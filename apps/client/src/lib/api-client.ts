import axios, { AxiosInstance, InternalAxiosRequestConfig } from "axios";
import APP_ROUTE, { isPublicRoutePath } from "@/lib/app-route.ts";
import { isCloud } from "@/lib/config.ts";
import { isNativeAuthEnabled } from "@/features/auth-native/lib/auth-mode.ts";
import { stepUpRedirectFor } from "@/features/request-errors/step-up.ts";

const api: AxiosInstance = axios.create({
  baseURL: "/api",
  withCredentials: true,
});

api.interceptors.response.use(
  (response) => {
    // we need the response headers for these endpoints
    const exemptEndpoints = [
      "/api/pages/export",
      "/api/spaces/export",
      "/api/docx-export",
      "/api/bases/export-csv",
    ];
    if (response.request.responseURL) {
      const path = new URL(response.request.responseURL)?.pathname;
      if (path && exemptEndpoints.includes(path)) {
        return response;
      }
    }

    return response.data;
  },
  async (error) => {
    if (error.response) {
      switch (error.response.status) {
        case 401: {
          const url = new URL(error.request.responseURL)?.pathname;
          if (window.location.pathname.startsWith("/share/")) return;

          // #310 self-heal: in remote (platform-integrated) mode the relayed Docmost session cookie
          // (`__Host-authToken`) can be stale/absent while the platform identity (`__Host-wiki_session`)
          // is still valid — most visibly right after the cookie-rename deploy, when every browser still
          // holds the old un-prefixed `authToken`. Re-mint the Docmost session ONCE and retry, instead of
          // bouncing an authenticated user to /login. `openDocmostSession` is imported dynamically to avoid
          // a static import cycle (auth-service imports this module). Loop-guarded via `_docmostRetry`;
          // falls through to the login wall if the re-mint also fails (the platform session is truly gone).
          // wiki-v2 #755: the collab-token request takes the same one re-mint (the editor's token refetch then
          // succeeds), but never the login wall (see the break below).
          // wiki-v2 #430: concurrent 401s share one in-flight re-mint (remintDocmostSession), so a page load's parallel
          // queries mint one session, not one each; each request still retries once.
          const config = error.config as
            | (InternalAxiosRequestConfig & { _docmostRetry?: boolean })
            | undefined;
          let remintError: unknown;
          if (
            !isNativeAuthEnabled() &&
            !isPublicRoutePath(window.location.pathname) &&
            config &&
            !config._docmostRetry
          ) {
            config._docmostRetry = true;
            try {
              await remintDocmostSession();
              return api(config);
            } catch (e) {
              // re-mint failed → fall through to the login wall below
              remintError = e;
            }
          }

          // wiki-v2 #755: a collab-token 401 left after the re-mint REJECTS with its AxiosError (401 is terminal for
          // the token query), never resolves `undefined` (read as a network error and retried for ~30 s) and never
          // bounces the tab to /login (upstream exempted this URL from the login wall). A re-mint that failed
          // transiently (no response, 429, 5xx) rejects with ITS error instead, so the token query retries it.
          if (url === "/api/auth/collab-token") {
            if (isTransientHttpFailure(remintError)) {
              return Promise.reject(remintError);
            }
            break;
          }

          // On a public route (front page / request-access), a 401 from an optional probe (e.g. the
          // anonymous `/users/me` auth check) must NOT hard-redirect to /login — let it reject so the
          // caller can render the public experience. Every other (authed) path still hits the wall.
          if (!isPublicRoutePath(window.location.pathname)) {
            redirectToLogin();
          }
          break;
        }
        case 403: {
          // wiki-v2 #713: a sensitive action whose session sign-in is not recent → the console re-confirms the
          // human and returns here (features/request-errors/step-up.ts). The error still rejects below.
          const stepUp = await stepUpRedirectFor(error, window.location);
          if (stepUp) window.location.assign(stepUp);
          break;
        }
        case 404:
          // Handle not found error
          // #384: a 404 with no/array message or an HTML body threw a TypeError out of the interceptor.
          if (
            typeof error.response.data?.message === "string" &&
            error.response.data.message
              .toLowerCase()
              .includes("workspace not found")
          ) {
            console.log("workspace not found");
            if (
              !isCloud() &&
              window.location.pathname != APP_ROUTE.AUTH.SETUP
            ) {
              window.location.href = APP_ROUTE.AUTH.SETUP;
            }
          }
          break;
        case 500:
          // Handle internal server error
          break;
        default:
          break;
      }
    }
    return Promise.reject(error);
  },
);

// wiki-v2 #430: ONE in-flight re-mint shared by every concurrent 401 (each mint creates a session row). The whole
// import + mint chain is memoized so the check is synchronous, and it is cleared when it settles, so a later 401 mints
// again. A failed mint rejects every waiter, and each falls to the login wall on its own.
let inflightRemint: Promise<void> | null = null;
function remintDocmostSession(): Promise<void> {
  inflightRemint ??= import("@/features/auth/services/auth-service.ts")
    .then(({ openDocmostSession }) => openDocmostSession())
    .finally(() => {
      inflightRemint = null;
    });
  return inflightRemint;
}

// wiki-v2 #755: the token query's own retryable set (shouldRetryCollabToken), for an axios error only.
function isTransientHttpFailure(error: unknown): boolean {
  if (!axios.isAxiosError(error)) return false;
  const status = error.response?.status;
  return status == null || status === 429 || status >= 500;
}

function redirectToLogin() {
  const exemptPaths = [
    APP_ROUTE.AUTH.LOGIN,
    APP_ROUTE.AUTH.SIGNUP,
    APP_ROUTE.AUTH.MFA_CHALLENGE,
    APP_ROUTE.AUTH.MFA_SETUP_REQUIRED,
    "/invites",
  ];
  if (!exemptPaths.some((path) => window.location.pathname.startsWith(path))) {
    const redirectTo = window.location.pathname;
    if (redirectTo === APP_ROUTE.HOME) {
      window.location.href = APP_ROUTE.AUTH.LOGIN;
    } else {
      const params = new URLSearchParams({ redirect: redirectTo });
      window.location.href = `${APP_ROUTE.AUTH.LOGIN}?${params.toString()}`;
    }
  }
}

export default api;
