import { lazy, Suspense, useState } from "react";
import { Modal, Text } from "@mantine/core";
import { useTranslation } from "react-i18next";
import type { FeedbackEntry } from "./use-feedback-entry";

/**
 * CCC fork addition (wiki-v2 #764): the "Send feedback" dialog's code loads on its first open, which keeps it (and its
 * form, schema and error table) out of the initial bundle. Once loaded it stays mounted, so the draft survives closing
 * the dialog. A load that fails opens a dialog that says so; the next attempt needs a reload.
 */
const FeedbackModalView = lazy(() =>
  import("./feedback-modal").then(
    (m) => ({ default: m.FeedbackModal }),
    () => ({ default: FeedbackUnavailable }),
  ),
);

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
    <Suspense fallback={null}>
      <FeedbackModalView entry={entry} />
    </Suspense>
  );
}
