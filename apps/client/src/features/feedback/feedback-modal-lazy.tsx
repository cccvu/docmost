import { Component, type ReactNode, Suspense, useState } from "react";
import { Modal, Text } from "@mantine/core";
import { useTranslation } from "react-i18next";
import { lazyWithReload } from "@/features/layout/lazy-with-reload";
import type { FeedbackEntry } from "./use-feedback-entry";

/**
 * CCC fork addition (wiki-v2 #764): the "Send feedback" dialog's code loads on its first open, which keeps it (and its
 * form, schema and error table) out of the initial bundle. Once loaded it stays mounted, so the draft survives closing
 * the dialog. A failed load reloads the document once (`lazy-with-reload.ts`, [I96]: a stale chunk after a deploy);
 * when it cannot, the dialog says the form could not be loaded instead of the error reaching the app.
 */
const FeedbackModalView = lazyWithReload(() =>
  import("./feedback-modal").then((m) => ({ default: m.FeedbackModal })),
);

class LoadFailed extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

function FeedbackUnavailable({ entry }: { entry: FeedbackEntry }) {
  const { t } = useTranslation();
  return (
    <Modal
      opened={entry.opened}
      onClose={entry.close}
      returnFocus={false}
      onExitTransitionEnd={entry.restoreFocus}
      title={t("Send feedback")}
      centered
      closeButtonProps={{ "aria-label": t("Close") }}
    >
      <Text size="sm" role="alert">
        {t("The feedback form could not be loaded. Reload the page and try again.")}
      </Text>
    </Modal>
  );
}

export function FeedbackModal({ entry }: { entry: FeedbackEntry }) {
  const [wanted, setWanted] = useState(false);
  if (entry.opened && !wanted) setWanted(true); // render-phase update: mounts on the first open, then stays
  if (!wanted) return null;
  return (
    <LoadFailed fallback={<FeedbackUnavailable entry={entry} />}>
      <Suspense fallback={null}>
        <FeedbackModalView entry={entry} />
      </Suspense>
    </LoadFailed>
  );
}
