// CCC fork addition: the space sidebar's "Import pages" dialog loads on its first open, which keeps it (and its
// importers, refusal sentences and summary toast) out of the initial bundle. Once loaded it stays mounted, as the
// dialog's own `keepMounted` intends: an import keeps running after the dialog closes. A failed load reloads the
// document once (`lazy-with-reload.ts`: a stale chunk after a deploy); when it cannot, the dialog says so.
import { Component, type ComponentProps, type ReactNode, Suspense, useState } from "react";
import { Modal, Text } from "@mantine/core";
import { useTranslation } from "react-i18next";
import { lazyWithReload } from "@/features/layout/lazy-with-reload";
import type PageImportModalImpl from "@/features/page/components/page-import-modal.tsx";

type Props = ComponentProps<typeof PageImportModalImpl>;

const PageImportModalView = lazyWithReload(() => import("@/features/page/components/page-import-modal.tsx"));

class LoadFailed extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

function ImportUnavailable({ open, onClose }: Props) {
  const { t } = useTranslation();
  return (
    <Modal opened={open} onClose={onClose} title={t("Import pages")} closeButtonProps={{ "aria-label": t("Close") }}>
      <Text size="sm" role="alert">
        {t("The import dialog could not be loaded. Reload the page and try again.")}
      </Text>
    </Modal>
  );
}

export function PageImportModal(props: Props) {
  const [wanted, setWanted] = useState(false);
  if (props.open && !wanted) setWanted(true); // render-phase update: mounts on the first open, then stays
  if (!wanted) return null;
  return (
    <LoadFailed fallback={<ImportUnavailable {...props} />}>
      <Suspense fallback={null}>
        <PageImportModalView {...props} />
      </Suspense>
    </LoadFailed>
  );
}
