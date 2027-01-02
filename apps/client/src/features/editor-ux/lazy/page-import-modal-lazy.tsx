// CCC fork addition: the space sidebar's "Import pages" dialog loads on its first open, which keeps it (and its
// importers, refusal sentences and summary toast) out of the initial bundle. Once loaded it stays mounted, as the
// dialog's own `keepMounted` intends: an import keeps running after the dialog closes. A failed load reloads the
// document once (`lazy-with-reload.ts`: a stale chunk after a deploy); when it cannot, the dialog says so.
import { type ComponentProps, Suspense, useCallback, useEffect, useState } from "react";
import { Modal, Text } from "@mantine/core";
import { useTranslation } from "react-i18next";
import { lazyWithReload } from "@/features/layout/lazy-with-reload";
import { LoadFailed } from "@/features/layout/load-failed-boundary";
import type PageImportModalImpl from "@/features/page/components/page-import-modal.tsx";

type Props = ComponentProps<typeof PageImportModalImpl>;

const PageImportModalView = lazyWithReload(() => import("@/features/page/components/page-import-modal.tsx"));

function ImportUnavailable({ open, onClose }: Props) {
  const { t } = useTranslation();
  const [mounted, setMounted] = useState(false);
  const markMounted = useCallback(() => setMounted(true), []);
  // mounts closed, then opens, so focus returns when it closes (as the dialog below)
  return (
    <>
      <Modal opened={open && mounted} onClose={onClose} title={t("Import pages")} closeButtonProps={{ "aria-label": t("Close") }}>
        <Text size="sm" role="alert">
          {t("The import dialog could not be loaded. Reload the page and try again.")}
        </Text>
      </Modal>
      <OnMounted then={markMounted} />
    </>
  );
}

/**
 * Runs `then` once it has committed beside a dialog: beside the loaded one (one Suspense boundary) it runs only once that
 * dialog mounted; beside the load-failure dialog, once it mounted closed.
 */
function OnMounted({ then }: { then: () => void }) {
  useEffect(then, [then]);
  return null;
}

export function PageImportModal(props: Props) {
  const [wanted, setWanted] = useState(false);
  const [mounted, setMounted] = useState(false);
  const markMounted = useCallback(() => setMounted(true), []);
  if (props.open && !wanted) setWanted(true); // render-phase update: mounts on the first open, then stays
  if (!wanted) return null;
  // The dialog mounts closed and then opens, as it did when always mounted: Mantine records the element to return
  // focus to when `opened` turns true, not when a modal mounts already open.
  return (
    <LoadFailed fallback={<ImportUnavailable {...props} />}>
      <Suspense fallback={null}>
        <PageImportModalView {...props} open={props.open && mounted} />
        <OnMounted then={markMounted} />
      </Suspense>
    </LoadFailed>
  );
}
