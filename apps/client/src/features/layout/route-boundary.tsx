// CCC (fork-owned): the error and Suspense boundary App.tsx wraps around <Routes>, inside the router.
//
// Suspense: a cold deep-link to a lazy route (lazy-pages.ts) shows the app's loader while the chunk loads,
// not a blank screen (in-app navigation keeps the current screen: React Router navigates in a transition).
// ErrorBoundary: a route that still fails after lazy-with-reload.ts declined to reload (offline, or a reload
// already happened inside its window), or any other render error, shows a Reload screen instead of
// unmounting the app. resetKeys=[pathname], so navigating away (Back) clears it. The error screen is a
// top-level page frame, so it carries the source offer unless a shell above it already does.
import { Suspense, type ReactNode } from "react";
import { useLocation } from "react-router-dom";
import { ErrorBoundary } from "react-error-boundary";
import { Button, Center, Loader } from "@mantine/core";
import { IconAlertTriangle } from "@tabler/icons-react";
import { useTranslation } from "react-i18next";
import { EmptyState } from "@/components/ui/empty-state.tsx";
import { SourceCodeFooter } from "@/features/public/components/source-code-link.tsx";
import { useSourceOfferInScope } from "@/features/public/source-offer-scope.ts";

export function RouteBoundary({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  return (
    <ErrorBoundary resetKeys={[pathname]} fallbackRender={() => <RouteLoadFailed />}>
      <Suspense fallback={<RouteLoading />}>{children}</Suspense>
    </ErrorBoundary>
  );
}

/** The same full-screen loader as `RootGate`. */
function RouteLoading() {
  const { t } = useTranslation();
  return (
    <Center h="100vh">
      <Loader aria-label={t("Loading")} />
    </Center>
  );
}

function RouteLoadFailed() {
  const { t } = useTranslation();
  const sourceOfferInScope = useSourceOfferInScope();
  return (
    <>
      {/* An alert, so a screen reader announces the failure that replaced the page. */}
      <div role="alert">
        <EmptyState
          icon={IconAlertTriangle}
          title={t("Failed to load page. An error occurred.")}
          action={
            <Button
              variant="default"
              size="sm"
              mt="xs"
              // A full document reload: a failed lazy chunk stays rejected until the document reloads.
              onClick={() => window.location.reload()}
            >
              {t("Reload")}
            </Button>
          }
        />
      </div>
      {!sourceOfferInScope && <SourceCodeFooter />}
    </>
  );
}
