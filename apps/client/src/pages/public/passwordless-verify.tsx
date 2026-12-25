import { useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import {
  Alert,
  Anchor,
  Button,
  Container,
  Text,
  Title,
  VisuallyHidden,
} from "@mantine/core";
import { Helmet } from "react-helmet-async";
import { Trans, useTranslation } from "react-i18next";
import { PublicShell } from "@/features/public/components/public-shell.tsx";
import { usePasswordless } from "@/features/public/hooks/use-passwordless.ts";
import {
  isRateLimited,
  tooManyRequestsMessage,
} from "@/features/public/otp-code.ts";
import { isUnavailable } from "@/features/request-errors/request-error.ts";
import APP_ROUTE from "@/lib/app-route.ts";
import { getAppName } from "@/lib/config.ts";

/**
 * Magic-link landing page (`/login/verify#token=...`).
 *
 * SECURITY — DO NOT AUTO-SUBMIT / AUTO-LOGIN HERE. Institutional mailboxes are fronted by Microsoft
 * Defender / Proofpoint "Safe Links", which pre-fetches every emailed URL AND executes the landing
 * page's JavaScript in a sandbox before the human ever clicks. Our sister project verified this in
 * production: a scanner bot redeemed each single-use token seconds before the real user (who then
 * got a 409). The token is therefore consumed ONLY by an explicit human button click below — a
 * scanner that merely loads this page (even running its JS) never clicks the button, so the token
 * survives until the person acts. Never add a useEffect that submits on mount.
 *
 * SECURITY — THE TOKEN IS IN THE FRAGMENT, NEVER THE QUERY STRING (issue #319). A fragment is never
 * put on the wire: the browser strips it before the request leaves, so it reaches neither the front
 * door, nor the ALB (whose access log records the full request line and offers no redaction, in an
 * AWS account shared with other VUIT projects), nor the WAF, nor any `Referer` header. Because the
 * GET that loads this page consumes nothing — see the click gate above — a token in that request
 * line would stay LIVE for its whole TTL. Reading `?token=` here, even as a fallback, would put it
 * back on the wire; the query string is deliberately ignored, and a test asserts that.
 */

/** The ONE place the link token is read. Fragment only — see the docblock above. */
function readLinkToken(hash: string): string {
  return new URLSearchParams(hash.replace(/^#/, "")).get("token") ?? "";
}

export default function PasswordlessVerify() {
  const { t } = useTranslation();
  const location = useLocation();
  const { hash } = location;
  const navigate = useNavigate();
  // Held in state rather than read at redeem time, because onComplete deliberately blanks the fragment before
  // redeeming — a later read of the address bar would come back empty.
  const [token, setToken] = useState(() => readLinkToken(hash));

  // ...but a first-render-only capture is NOT enough. Opening a second sign-in link in a tab that is already
  // on this page changes only the fragment, which is a SAME-DOCUMENT navigation: this component never
  // remounts, so it would keep redeeming the FIRST link's token and the user would get "invalid, expired, or
  // already used" on a link that is none of those. Caught in a real browser, not by a unit test.
  //
  // This effect only READS the fragment. It must never call completeSignIn — see the Safe-Links docblock
  // above; a scanner runs this page's JS, and an effect that submits is exactly the token burn we prevent.
  // It also never CLEARS the token: onComplete blanks the fragment on purpose, and losing the token between
  // that write and the request would break the very sign-in it is redeeming.
  useEffect(() => {
    const next = readLinkToken(hash);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- syncs from the URL fragment (an external system the router owns); guarded, so it settles in one extra render
    if (next && next !== token) setToken(next);
  }, [hash, token]);
  const { completeSignIn, isVerifying } = usePasswordless();
  const [error, setError] = useState<string | null>(null);
  // The token a session-bridge failure spent: redeeming it again can only fail, so its button is withdrawn. Keyed
  // by token, so a fresh link opened in this tab gets its button back.
  const [spentToken, setSpentToken] = useState<string | null>(null);
  const spent = spentToken !== null && spentToken === token;
  const incompleteRef = useRef<HTMLDivElement>(null);
  const incomplete = !token;
  useEffect(() => {
    if (incomplete) incompleteRef.current?.focus();
  }, [incomplete]);
  // The withdrawn button had focus: hand it to the way forward, not to the page body.
  const backToSignInRef = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    if (spent) backToSignInRef.current?.focus();
  }, [spent]);

  /**
   * Drop the live token from the address bar and from this history entry at the moment the user commits
   * to redeeming it. NOT on mount: a reload before the click must still work, and until the click this
   * URL is the only copy the user holds. (History is synced across devices by some browsers, so a
   * consumed token left in the bar outlives the tab.)
   *
   * Written through the router that also reads the location, as a REPLACE that carries the entry's own state
   * forward, so the router's per-entry bookkeeping is never discarded. Returns the fragment it removed so a
   * FAILED redeem can put it back — see onComplete. Never throws: this is a cosmetic cleanup, and a failure here
   * must not be allowed to prevent the sign-in it precedes.
   */
  function replaceFragment(nextHash: string): void {
    try {
      navigate(
        { pathname: location.pathname, search: location.search, hash: nextHash },
        { replace: true, state: location.state },
      );
    } catch {
      /* cosmetic only */
    }
  }

  function stripFragment(): string {
    const previous = hash;
    if (previous) replaceFragment("");
    return previous;
  }

  async function onComplete() {
    setError(null);
    const removed = stripFragment();
    try {
      await completeSignIn({ token });
    } catch (err) {
      // The link was valid but the session bridge failed → say so, don't cry "invalid link". The token is spent by
      // then, so only a new link helps: the fragment stays gone and the button is withdrawn.
      if ((err as { stage?: string })?.stage === "bridge") {
        setSpentToken(token);
        setError(
          t(
            "You're verified, but we couldn't open your workspace session. Request a new sign-in link to try again.",
          ),
        );
        return;
      }
      // Otherwise the redeem did not succeed, so the token may well still be LIVE (a 429, a 5xx or a dropped
      // connection consumes nothing). We just deleted the user's only copy of it, so put it back: a reload after a
      // failed attempt must still work, or a transient network blip turns into "this sign-in link is invalid".
      // Restoring a token that IS dead is harmless.
      if (removed) {
        // Cosmetic only — `token` is still in React state, so the retry button works regardless.
        replaceFragment(removed);
      }
      setError(
        isRateLimited(err)
          ? // A throttle says so: the link may still be good once the wait is over.
            tooManyRequestsMessage(err, t)
          : isUnavailable(err)
            ? // A 5xx or no answer at all says nothing about the link.
              t("Temporarily unavailable, try again.")
            : t(
                "This sign-in link is invalid, expired, or already used. Please request a new one.",
              ),
      );
    }
  }

  return (
    <>
      <Helmet>
        <title>
          {t("Complete sign-in")} — {getAppName()}
        </title>
      </Helmet>

      <PublicShell>
        <Container size={460} py={{ base: 32, sm: 64 }}>
          <Title order={1} size="h2" ta="center" fw={600} mb="xs">
            {t("Complete sign-in")}
          </Title>

          {/* Always mounted, so the busy state is announced when it appears (a region that arrives with its text often is not). */}
          <VisuallyHidden role="status">
            {isVerifying ? t("Signing you in…") : ""}
          </VisuallyHidden>

          {!token ? (
            // A first-paint `role="alert"` can be announced before the live region exists, so the notice takes
            // focus on mount instead and is read as the focused element.
            <Alert
              ref={incompleteRef}
              color="yellow"
              title={t("Link incomplete")}
              role="group"
              tabIndex={-1}
            >
              {/*
                Only a link-only email (cccvu/wiki-v2#815, `link_fallback`) carries a link, and it carries no code,
                so the notice never points at a code: it sends the user to request a new email, which supersedes
                the broken link. One translation unit, so a language may order the sentence as it needs.
              */}
              <Trans
                i18nKey="This sign-in link is missing its token, so it cannot sign you in. Open the <signin>sign-in page</signin> and request a new sign-in email."
                components={{
                  signin: <Anchor component={Link} to={APP_ROUTE.AUTH.LOGIN} />,
                }}
              />
            </Alert>
          ) : (
            <>
              {!spent && (
                <Text c="dimmed" ta="center" mb="lg">
                  {t("For your security, click below to finish signing in.")}
                </Text>
              )}
              {error && (
                <Alert color="red" mb="md" role="alert">
                  {error}
                  {!spent && (
                    <>
                      {" "}
                      <Anchor component={Link} to={APP_ROUTE.AUTH.LOGIN}>
                        {t("Back to sign in")}
                      </Anchor>
                    </>
                  )}
                </Alert>
              )}
              {spent ? (
                <Button
                  ref={backToSignInRef}
                  component={Link}
                  to={APP_ROUTE.AUTH.LOGIN}
                  fullWidth
                >
                  {t("Back to sign in")}
                </Button>
              ) : (
                <Button
                  fullWidth
                  loading={isVerifying}
                  aria-busy={isVerifying}
                  onClick={onComplete}
                >
                  {t("Complete sign-in")}
                </Button>
              )}
            </>
          )}
        </Container>
      </PublicShell>
    </>
  );
}
