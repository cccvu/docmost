import { Modal, Text, ScrollArea } from "@mantine/core";
import { IconFileOff, IconTable } from "@tabler/icons-react";
import { useTranslation } from "react-i18next";
import ReadonlyPageEditor from "@/features/editor/readonly-page-editor.tsx";
import { EmptyState } from "@/components/ui/empty-state.tsx";

interface Props {
  opened: boolean;
  onClose: () => void;
  pageTitle: string;
  pageContent: any;
  isBase?: boolean;
  contentOmitted?: boolean;
}

export default function TrashPageContentModal({
  opened,
  onClose,
  pageTitle,
  pageContent,
  isBase,
  contentOmitted,
}: Props) {
  const { t } = useTranslation();
  const title = pageTitle || t("Untitled");

  return (
    <Modal.Root size={1200} opened={opened} onClose={onClose} aria-label={t("Preview")}>
      <Modal.Overlay />
      <Modal.Content style={{ overflow: "hidden" }}>
        <Modal.Header>
          <Modal.Title>
            <Text size="md" fw={500}>
              {t("Preview")}
            </Text>
          </Modal.Title>
          <Modal.CloseButton aria-label={t("Close")} />
        </Modal.Header>
        <Modal.Body p={0}>
          <ScrollArea h="650" w="100%" scrollbarSize={5}>
            {isBase ? (
              <EmptyState
                icon={IconTable}
                title={t("Base preview unavailable")}
                description={t("Restore this base to view its contents.")}
              />
            ) : contentOmitted ? (
              // CCC: the server leaves a very large page's content out of the trash list.
              <EmptyState
                icon={IconFileOff}
                title={t("Preview unavailable")}
                description={t(
                  "This page is too large to preview. Restore it to view its contents.",
                )}
              />
            ) : (
              <ReadonlyPageEditor title={title} content={pageContent} />
            )}
          </ScrollArea>
        </Modal.Body>
      </Modal.Content>
    </Modal.Root>
  );
}
