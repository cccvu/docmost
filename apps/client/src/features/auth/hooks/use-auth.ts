import { useState } from "react";
import {
  logout,
  setupWorkspace,
} from "@/features/auth/services/auth-service";
import { useNavigate } from "react-router-dom";
import { useAtom } from "jotai";
import { currentUserAtom } from "@/features/user/atoms/current-user-atom";
import { ISetupWorkspace } from "@/features/auth/types/auth.types";
import { notifications } from "@mantine/notifications";
import { IAcceptInvite } from "@/features/workspace/types/workspace.types.ts";
import {
  acceptInvitation,
  createWorkspace,
} from "@/features/workspace/services/workspace-service.ts";
import APP_ROUTE from "@/lib/app-route.ts";
import { RESET } from "jotai/utils";
import { useTranslation } from "react-i18next";
import { isCloud } from "@/lib/config.ts";
import { exchangeTokenRedirectUrl, getHostnameUrl } from "@/ee/utils.ts";
import { prepareCollabSignOut } from "@/features/editor-ux/collab-local-copy"; // CCC (wiki-v2 #867)
import { confirmCollabSignOut } from "@/features/editor-ux/collab-sign-out-confirm"; // CCC (wiki-v2 #867)

// NOTE: password sign-in (`handleSignIn`/`signIn`) was removed — the platform is passwordless
// (magic link + OTP, issue #4). The two-step "mint platform session → openDocmostSession before
// navigate" now lives in features/public/hooks/use-passwordless.ts. The password-lifecycle handlers
// (forgot/reset/change/verify-token) were removed with their dead UI (issue #52); useAuth now owns only
// logout, workspace setup, and invitation signup.

/** CCC (wiki-v2 #867): a sign-out is under way in this tab (module-wide: every useAuth() shares it). */
let signOutInFlight = false;

export default function useAuth() {
  const { t } = useTranslation();
  const [isLoading, setIsLoading] = useState(false);
  const navigate = useNavigate();
  const [currentUser, setCurrentUser] = useAtom(currentUserAtom);

  const handleInvitationSignUp = async (data: IAcceptInvite) => {
    setIsLoading(true);

    try {
      const response = await acceptInvitation(data);
      setIsLoading(false);

      if (response?.requiresLogin) {
        notifications.show({
          message: t(
            "Account created successfully. Please log in to set up two-factor authentication.",
          ),
        });
        navigate(APP_ROUTE.AUTH.LOGIN);
      } else {
        navigate(APP_ROUTE.HOME);
      }
    } catch (err) {
      setIsLoading(false);
      notifications.show({
        message: err.response?.data.message,
        color: "red",
      });
    }
  };

  const handleSetupWorkspace = async (data: ISetupWorkspace) => {
    setIsLoading(true);

    try {
      if (isCloud()) {
        const res = await createWorkspace(data);

        if (res?.requiresEmailVerification) {
          const hostname = res?.workspace?.hostname;
          if (hostname) {
            window.location.href =
              getHostnameUrl(hostname) +
              `/verify-email?email=${encodeURIComponent(data.email)}&sig=${res.emailSignature}`;
          }
          return;
        }

        const hostname = res?.workspace?.hostname;
        const exchangeToken = res?.exchangeToken;
        if (hostname && exchangeToken) {
          window.location.href = exchangeTokenRedirectUrl(
            hostname,
            exchangeToken,
          );
        }
      } else {
        const res = await setupWorkspace(data);
        setIsLoading(false);
        navigate(APP_ROUTE.HOME);
      }
    } catch (err) {
      setIsLoading(false);
      notifications.show({
        message: err.response?.data.message,
        color: "red",
      });
    }
  };

  const handleLogout = async () => {
    // CCC (wiki-v2 #867): one sign-out at a time (a second click while the copies are counted, or while the
    // question is open, would stack a second question).
    if (signOutInFlight) return;
    signOutInFlight = true;
    try {
      setIsLoading(true);
      // CCC (wiki-v2 #867): ask first when this user's collab copies hold unsaved changes ("Stay signed in"
      // revokes nothing); the copies to delete are recorded before the revoke and deleted after it.
      const purge = await prepareCollabSignOut(currentUser?.user?.id, (n) => confirmCollabSignOut(n, t));
      if (!purge) {
        setIsLoading(false);
        return;
      }
      setCurrentUser(RESET);
      try {
        await logout();
      } catch {
        // CCC (wiki-v2 #917, #867): logout() throws when the sign-out did not happen (native: the POST failed;
        // remote: neither request ended a session). The RESET above has already unmounted the tree and the
        // session is still open, so reload: the page comes back honestly signed in instead of blank, and a
        // shared machine is not told it signed out.
        purge.withdraw(); // CCC (wiki-v2 #867): still signed in, so nothing is deleted
        window.location.reload();
        return;
      }
      await purge.run(); // CCC (wiki-v2 #867): bounded, never throws
      window.location.replace(`${APP_ROUTE.AUTH.LOGIN}?logout=1`);
    } finally {
      signOutInFlight = false;
    }
  };

  return {
    invitationSignup: handleInvitationSignUp,
    setupWorkspace: handleSetupWorkspace,
    logout: handleLogout,
    isLoading,
  };
}
