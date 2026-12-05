/**
 * wiki-v2 issue 1032 — an imported page's stored forms, built in the converter child process.
 *
 * Fork-owned. A Markdown or HTML import converts the page to ProseMirror JSON in the child (`to-json`); the engine then
 * took the title from it, and built its plain text (`jsonToText`) and its Yjs state (`ImportService.createYdoc`) on its
 * MAIN thread: for an honest 4 MiB page about 0.8 s (laptop) with nothing else served. With the `page` option the
 * `to-json` op does that work too (`importPageFromJson`, child side) and returns all four; the engine only copies the
 * Yjs bytes into a Buffer (content-parse.service.ts `parseImportPage`, which checks the reply first).
 *
 * `splitImportTitle` is upstream's `ImportService.extractTitleAndRemoveHeading`, copied unchanged so the child can run
 * it without loading the service (Nest), and `pageContentOrDefault` is upstream's `getProsemirrorContent` (whose module
 * loads the export helpers). Port upstream changes of either here (UPSTREAM_MODIFICATIONS §147); import-page.spec.ts
 * compares them with the originals.
 */
import { TiptapTransformer } from '@hocuspocus/transformer';
import * as Y from 'yjs';
import { jsonToText, tiptapExtensions } from '../../collaboration/collaboration.util';

/** How the page's title is taken: the single-file import takes any heading level, the zip import level 1 only. */
export interface ImportPageOptions {
  anyHeadingLevel?: boolean;
}

/** What the child returns for an imported page (structured-clone safe). */
export interface ImportPageResult {
  title: string | null;
  /** The page's ProseMirror JSON, its title heading removed. */
  content: Record<string, unknown>;
  textContent: string;
  /** `Y.encodeStateAsUpdate` of the page's Yjs document. */
  ydoc: Uint8Array;
}

/** Upstream's `getProsemirrorContent` (common/helpers/prosemirror/utils.ts), unchanged. */
export function pageContentOrDefault(content: any) {
  return (
    content ?? {
      type: 'doc',
      content: [{ type: 'paragraph', attrs: { textAlign: 'left' } }],
    }
  );
}

/** Upstream's `ImportService.extractTitleAndRemoveHeading`, unchanged. */
export function splitImportTitle(prosemirrorState: any, opts?: ImportPageOptions) {
  let title: string | null = null;

  const content = prosemirrorState.content ?? [];
  const firstNode = content[0];

  const isTitleHeading =
    firstNode?.type === 'heading' &&
    (opts?.anyHeadingLevel || firstNode.attrs?.level === 1);

  if (isTitleHeading) {
    const headingText = (firstNode.content ?? [])
      .map((node: any) => node.text ?? '')
      .join('')
      .trim();

    if (headingText) {
      title = headingText;
      content.shift();
    }
  }

  // ensure at least one paragraph
  if (content.length === 0) {
    content.push({
      type: 'paragraph',
      content: [],
    });
  }

  return {
    title,
    prosemirrorJson: {
      ...prosemirrorState,
      content,
    },
  };
}

/**
 * Child side: what the import loop did after the conversion — `getProsemirrorContent`, the title, `jsonToText`,
 * `createYdoc` — on the converted JSON.
 */
export function importPageFromJson(json: unknown, opts: ImportPageOptions): ImportPageResult {
  const { title, prosemirrorJson } = splitImportTitle(pageContentOrDefault(json), opts);
  const ydoc = TiptapTransformer.toYdoc(prosemirrorJson, 'default', tiptapExtensions);
  return {
    title,
    content: prosemirrorJson,
    textContent: jsonToText(prosemirrorJson),
    ydoc: Y.encodeStateAsUpdate(ydoc),
  };
}
