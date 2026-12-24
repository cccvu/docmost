import { NodeViewProps, NodeViewWrapper } from "@tiptap/react";
import React, { useMemo, useCallback } from "react";
import clsx from "clsx";
import {
  ActionIcon,
  Button,
  Card,
  FocusTrap,
  Group,
  Popover,
  Text,
  TextInput,
} from "@mantine/core";
import { IconEdit } from "@tabler/icons-react";
import { z } from "zod/v4";
import { useForm } from "@mantine/form";
import { zod4Resolver } from "mantine-form-zod-resolver";
import { notifications } from "@mantine/notifications";
import { useTranslation } from "react-i18next";
import i18n from "i18next";
import {
  getEmbedProviderById,
  getEmbedUrlAndProvider,
  sanitizeUrl,
} from "@docmost/editor-ext";
import { ResizableWrapper } from "../common/resizable-wrapper";
import classes from "./embed-view.module.css";

const schema = z.object({
  url: z.url({ message: i18n.t("Please enter a valid url") }).trim(),
});

export default function EmbedView(props: NodeViewProps) {
  const { t } = useTranslation();
  const { node, selected, updateAttributes, editor } = props;
  const { src, provider, width: nodeWidth, height: nodeHeight } = node.attrs;
  // CCC: a stored provider may be null or an id this build does not know; the view must still render.
  const embedProvider = useMemo(
    () => (typeof provider === "string" ? getEmbedProviderById(provider) : undefined),
    [provider],
  );

  const embedUrl = useMemo(() => {
    if (src) {
      return getEmbedUrlAndProvider(src).embedUrl;
    }
    return null;
  }, [src]);

  const embedForm = useForm<{ url: string }>({
    initialValues: {
      url: "",
    },
    validate: zod4Resolver(schema),
  });

  const handleResize = useCallback(
    (newWidth: number, newHeight: number) => {
      updateAttributes({ width: newWidth, height: newHeight });
    },
    [updateAttributes],
  );

  async function onSubmit(data: { url: string }) {
    if (!editor.isEditable) {
      return;
    }

    if (embedProvider) {
      if (embedProvider.id === "iframe") {
        updateAttributes({ src: sanitizeUrl(data.url) });
        return;
      }
      if (embedProvider.regex.test(data.url)) {
        updateAttributes({ src: sanitizeUrl(data.url) });
      } else {
        notifications.show({
          message: t("Invalid {{provider}} embed link", {
            provider: embedProvider.name,
          }),
          position: "top-right",
          color: "red",
        });
      }
    } else {
      // CCC: with no known provider there is no rule to check the link against, so refuse it visibly.
      notifications.show({
        message: t("Unsupported embed provider"),
        position: "top-right",
        color: "red",
      });
    }
  }

  return (
    <NodeViewWrapper data-drag-handle className={classes.embedNodeView}>
      {embedUrl ? (
        <div className={classes.embedContainer}>
          <ResizableWrapper
            initialWidth={nodeWidth || 800}
            initialHeight={nodeHeight || 600}
            minWidth={200}
            maxWidth={1200}
            minHeight={200}
            maxHeight={1200}
            onResize={handleResize}
            isEditable={editor.isEditable}
            selected={selected}
            className={clsx(classes.embedWrapper, {
              "ProseMirror-selectednode": selected,
            })}
          >
            <iframe
              className={classes.embedIframe}
              src={sanitizeUrl(embedUrl)}
              title={embedProvider ? t("Embed {{provider}}", { provider: embedProvider.name }) : t("Embed")}
              allow="encrypted-media; clipboard-read; clipboard-write; picture-in-picture;"
              loading="lazy"
              sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-downloads"
              allowFullScreen
              frameBorder="0"
            />
          </ResizableWrapper>
        </div>
      ) : (
        <Popover
          width={300}
          position="bottom"
          withArrow
          shadow="md"
          disabled={!editor.isEditable}
        >
          <Popover.Target>
            <Card
              radius="md"
              p="xs"
              style={{
                display: "flex",
                justifyContent: "center",
                alignItems: "center",
              }}
              withBorder
              className={clsx(selected ? "ProseMirror-selectednode" : "")}
            >
              <div style={{ display: "flex", alignItems: "center" }}>
                <ActionIcon
                  variant="transparent"
                  color="gray"
                  aria-label={t("Edit embed")}
                >
                  <IconEdit size={18} />
                </ActionIcon>

                <Text component="span" size="lg" c="dimmed">
                  {embedProvider ? t("Embed {{provider}}", { provider: embedProvider.name }) : t("Embed")}
                </Text>
              </div>
            </Card>
          </Popover.Target>
          <Popover.Dropdown bg="var(--mantine-color-body)">
            <form onSubmit={embedForm.onSubmit(onSubmit)}>
              <FocusTrap active={true}>
                <TextInput
                  placeholder={
                    embedProvider
                      ? t("Enter {{provider}} link to embed", { provider: embedProvider.name })
                      : t("Enter link to embed")
                  }
                  key={embedForm.key("url")}
                  {...embedForm.getInputProps("url")}
                  data-autofocus
                />
              </FocusTrap>

              <Group justify="center" mt="xs">
                <Button type="submit">{t("Embed link")}</Button>
              </Group>
            </form>
          </Popover.Dropdown>
        </Popover>
      )}
    </NodeViewWrapper>
  );
}
