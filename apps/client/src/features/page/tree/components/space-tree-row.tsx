import { useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useAtom } from "jotai";
import { useTranslation } from "react-i18next";
import { ActionIcon, Loader, rem, Tooltip } from "@mantine/core";
import {
  IconChevronDown,
  IconChevronRight,
  IconFileDescription,
  IconPlus,
  IconPointFilled,
  IconTable,
} from "@tabler/icons-react";

import { queryClient } from "@/main.tsx";
import { buildPageUrl } from "@/features/page/page.utils.ts";
import { getPageTitle } from "@/features/page/page.utils";
import { getPageById } from "@/features/page/services/page-service.ts";
import { fetchAllAncestorChildren } from "@/features/page/queries/page-query.ts";
import { mobileSidebarAtom } from "@/components/layouts/global/hooks/atoms/sidebar-atom.ts";
import { useToggleSidebar } from "@/components/layouts/global/hooks/hooks/use-toggle-sidebar.ts";

import { treeDataAtom } from "@/features/page/tree/atoms/tree-data-atom.ts";
import { treeModel } from "@/features/page/tree/model/tree-model";
import { useTreeMutation } from "@/features/page/tree/hooks/use-tree-mutation.ts";
import { useIsTruncated } from "@/features/layout/use-is-truncated.ts";
import type { SpaceTreeNode } from "@/features/page/tree/types.ts";
import type { RenderRowProps } from "./doc-tree";
import { NodeMenu } from "./space-tree-node-menu";
import classes from "@/features/page/tree/styles/tree.module.css";

type SpaceTreeRowProps = RenderRowProps<SpaceTreeNode> & {
  readOnly: boolean;
};

export function SpaceTreeRow({
  node,
  isOpen,
  hasChildren,
  toggleOpen,
  rowRef,
  tabIndex,
  treeItemProps,
  readOnly,
}: SpaceTreeRowProps) {
  const { t } = useTranslation();
  const { spaceSlug } = useParams();
  const [, setTreeData] = useAtom(treeDataAtom);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [mobileSidebarOpened] = useAtom(mobileSidebarAtom);
  const toggleMobileSidebar = useToggleSidebar(mobileSidebarAtom);

  // CCC: reveal the full page title on hover, but only when the row actually truncates
  // it — a title that already fits shows no redundant tooltip (shared useIsTruncated hook).
  const {
    ref: titleRef,
    isTruncated: isTitleTruncated,
    measure: measureTitle,
  } = useIsTruncated<HTMLSpanElement>();

  const canEdit = !readOnly && node.canEdit !== false;
  const pageUrl = buildPageUrl(spaceSlug, node.slugId, node.name);
  const title = getPageTitle(node.name, node.isBase, t);

  const prefetchPage = () => {
    timerRef.current = setTimeout(async () => {
      const page = await queryClient.fetchQuery({
        queryKey: ["pages", node.id],
        queryFn: () => getPageById({ pageId: node.id }),
        staleTime: 5 * 60 * 1000,
      });
      if (page?.slugId) {
        queryClient.setQueryData(["pages", page.slugId], page);
      }
    }, 150);
  };

  const cancelPagePrefetch = () => {
    if (timerRef.current) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  };

  const handleLoadChildren = async () => {
    if (!node.hasChildren) return;
    try {
      const childrenTree = await fetchAllAncestorChildren({
        pageId: node.id,
        spaceId: node.spaceId,
      });
      setTreeData((prev) =>
        treeModel.appendChildren(prev, node.id, childrenTree),
      );
    } catch (error) {
      console.error("Failed to fetch children:", error);
    }
  };

  return (
    <Link
      ref={rowRef as React.Ref<HTMLAnchorElement>}
      to={pageUrl}
      className={classes.node}
      tabIndex={tabIndex}
      {...treeItemProps}
      onClick={() => {
        if (mobileSidebarOpened) {
          toggleMobileSidebar();
        }
      }}
      onMouseEnter={prefetchPage}
      onMouseLeave={cancelPagePrefetch}
    >
      <PageArrow
        isOpen={isOpen}
        hasChildren={hasChildren}
        onToggle={toggleOpen}
      />

      {/* CCC: the page icon is a single default document/table glyph — the emoji picker was
          removed for a consistent, professional look (issue: UI polish). */}
      <span
        aria-hidden
        style={{
          marginRight: "4px",
          display: "inline-flex",
          alignItems: "center",
        }}
      >
        {node.isBase ? (
          <IconTable size={18} />
        ) : (
          <IconFileDescription size={18} />
        )}
      </span>

      <Tooltip
        label={title}
        disabled={!isTitleTruncated}
        openDelay={500}
        position="top-start"
        withinPortal
        multiline
      >
        <span
          ref={titleRef}
          className={classes.text}
          onMouseEnter={measureTitle}
        >
          {title}
        </span>
      </Tooltip>

      <div className={classes.actions}>
        <NodeMenu node={node} canEdit={canEdit} />

        {canEdit && (
          <CreateNode
            node={node}
            isOpen={isOpen}
            hasChildren={hasChildren}
            onToggle={toggleOpen}
            onExpandTree={handleLoadChildren}
          />
        )}
      </div>
    </Link>
  );
}

interface PageArrowProps {
  isOpen: boolean;
  hasChildren: boolean;
  onToggle: () => void;
}

function PageArrow({ isOpen, hasChildren, onToggle }: PageArrowProps) {
  const { t } = useTranslation();

  if (!hasChildren) {
    return (
      <span
        aria-hidden
        className={classes.actionIcon}
        style={{
          width: 20,
          height: 20,
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          flexShrink: 0,
        }}
      >
        <IconPointFilled size={8} />
      </span>
    );
  }

  return (
    <ActionIcon
      size={20}
      variant="subtle"
      color="gray"
      className={classes.actionIcon}
      aria-label={isOpen ? t("Collapse") : t("Expand")}
      aria-expanded={isOpen}
      tabIndex={-1}
      onClick={(e) => {
        e.preventDefault();
        e.stopPropagation();
        onToggle();
      }}
    >
      {isOpen ? (
        <IconChevronDown stroke={2} size={18} />
      ) : (
        <IconChevronRight stroke={2} size={18} />
      )}
    </ActionIcon>
  );
}

interface CreateNodeProps {
  node: SpaceTreeNode;
  isOpen: boolean;
  hasChildren: boolean;
  onToggle: () => void;
  onExpandTree: () => Promise<void> | void;
}

function CreateNode({
  node,
  isOpen,
  hasChildren,
  onToggle,
  onExpandTree,
}: CreateNodeProps) {
  const { t } = useTranslation();
  const { handleCreate, isCreating } = useTreeMutation(node.spaceId);
  // CCC: busy from the click, including the lazy-load before a create under an unexpanded parent. The ref guards a
  // re-click within one render; the hook guards the create itself.
  const expandingRef = useRef(false);
  const [expanding, setExpanding] = useState(false);
  const busy = expanding || isCreating(node.id);

  async function handleClickCreate() {
    if (expandingRef.current || isCreating(node.id)) return;
    if (node.hasChildren && !hasChildren) {
      // Expand and lazy-load before creating a child. handleCreate reads the
      // latest tree imperatively (via useStore) so we no longer need a
      // setTimeout to wait for React to rerun the closure with fresh data.
      expandingRef.current = true;
      setExpanding(true);
      try {
        if (!isOpen) onToggle();
        await onExpandTree();
        handleCreate(node.id);
      } finally {
        expandingRef.current = false;
        setExpanding(false);
      }
      return;
    }
    if (!isOpen) onToggle();
    handleCreate(node.id);
  }

  return (
    <ActionIcon
      variant="subtle"
      color="gray"
      className={classes.actionIcon}
      aria-label={t("Create subpage of {{name}}", { name: node.name || t("untitled") })}
      tabIndex={-1}
      // CCC: busy without `disabled`, so a focused "+" keeps focus if the create is refused.
      aria-busy={busy}
      aria-disabled={busy || undefined}
      onClick={(e) => {
        // Before any early return: the "+" sits inside the row's link, so a busy click must not navigate.
        e.preventDefault();
        e.stopPropagation();
        handleClickCreate();
      }}
    >
      {busy ? (
        <Loader size={16} />
      ) : (
        <IconPlus style={{ width: rem(20), height: rem(20) }} stroke={2} />
      )}
    </ActionIcon>
  );
}
