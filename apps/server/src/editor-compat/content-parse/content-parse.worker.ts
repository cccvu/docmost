/**
 * #626 — the conversions of untrusted HTML/Markdown, run in the converter CHILD PROCESS (wiki-v2 issue 1032).
 *
 * Fork-owned. Runs the SAME conversions the engine always ran (`markdownToHtml`, `htmlToJson`), but off the main
 * thread, so the parent (`content-parse.service.ts`) can bound them: a deadline enforced with SIGKILL (which stops even
 * a synchronous parse), a kernel data cap (`ulimit -d`) and a V8 heap cap on the child's own command line, and the node
 * and character caps below. Loaded once per child and reused: loading the parsers takes ~0.5–1.4 s, too much to pay on
 * every write. This module holds the conversions only; `content-parse.child.ts` is the process entry and
 * `content-parse.ops.ts` the op table that dispatches to them.
 *
 * #716: it also SERIALIZES a stored page for the native export (`serialize`: ProseMirror JSON → the export's HTML or
 * Markdown), which upstream builds with a happy-dom window and, for Markdown, a jsdom one per page on the main thread:
 * ~0.9 s for the legit 990 KB page on a laptop, ~2.5 s for a table-heavy one (WS5 step 0). Everything it needs is
 * already loaded here (editor-ext imports Turndown, which loads jsdom), so no new heap.
 *
 * Protocol (content-parse.child.ts): the child posts `{ ready: true, canary }` once loaded, then answers each
 * `ParseRequest` with one `ParseReply` carrying the same `id`. Never throws across the boundary: every failure is a
 * reply.
 */
import { markdownToHtml } from '@docmost/editor-ext';
import { htmlToJson, jsonToHtml } from '../../collaboration/collaboration.util';
import { htmlToMarkdownReleasingDom } from '../html-to-markdown';
import type { ChildOpName } from './converter-protocol';
import { importPageFromJson, type ImportPageOptions } from '../import/import-page';

export type ParseFormat = 'html' | 'markdown';

export type ParseRequest =
  /**
   * HTML or Markdown → ProseMirror JSON, as a page write stores it. wiki-v2 issue 1032: with `page` (an import), the
   * result is the imported page's stored forms instead (import-page.ts `importPageFromJson`: title, content, text, Yjs
   * state), built here rather than on the engine's main thread.
   */
  | {
      id: number;
      op: 'to-json';
      format: ParseFormat;
      content: string;
      maxNodes: number;
      maxChars: number;
      page?: ImportPageOptions;
    }
  /** Markdown → HTML only: the importers rewrite the HTML before it is converted to JSON. */
  | { id: number; op: 'markdown-to-html'; content: string; maxChars: number }
  /**
   * #716: a stored page (ProseMirror JSON) → the native export's HTML or Markdown, exactly as `ExportService.exportPage`
   * composed it upstream (the Markdown drops `<colgroup>` first). The output is capped at `maxChars` with an O(1)
   * length check, before and after Turndown.
   */
  | { id: number; op: 'serialize'; format: ParseFormat; json: unknown; maxChars: number }
  /**
   * wiki-v2 issue 1032: an op a lazily loaded child module serves (`content-parse.ops.ts`: the import pre-pass ops live in
   * `editor-compat/import/import-prepass`). `payload` is the op's own input; `maxChars` caps its output.
   */
  | { id: number; op: ChildOpName; payload: unknown; maxChars: number };

export type { ChildOpName };

/**
 * Why a conversion was refused on its bounds. wiki-v2 issue 1032: `memory` is an allocation the child's data cap (or V8)
 * refused inside the conversion (`RangeError: Array buffer allocation failed`), answered like every other bound;
 * `attachments` is the import pre-pass's per-page attachment reference cap (editor-compat/import/import-bounds.ts),
 * whose answer names its `limit`, as does `metadata`, the most entries of an export's metadata file an import reads.
 */
export type TooComplexDetail = 'nodes' | 'chars' | 'depth' | 'memory' | 'attachments' | 'metadata';

export type ParseReply =
  | { id: number; ok: true; result: unknown; nodes?: number }
  | { id: number; ok: false; reason: 'invalid' }
  /** wiki-v2 issue 1032: the op's module could not be loaded in the child (answered 503, logged). */
  | { id: number; ok: false; reason: 'unavailable' }
  | { id: number; ok: false; reason: 'too_complex'; detail: TooComplexDetail; limit?: number };

/** `Omit` applied to each member of a union (plain `Omit` would merge them). */
export type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** A reply before the dispatcher stamps the request's `id` on it: what an op handler returns. */
export type OpResult = DistributiveOmit<ParseReply, 'id'>;

/**
 * wiki-v2 issue 1032: the child's boot check of its kernel data cap (content-parse.child.ts `rlimitCanary`). `checked` is
 * false where it cannot be checked (not Linux); `ok` is whether the cap is in force at the configured size.
 */
export interface RlimitCanary {
  checked: boolean;
  ok: boolean;
  /** For the log line: why it failed, or why it was not checked. */
  reason?: string;
}

/**
 * wiki-v2 #1119: the child's boot step that lowers its own CPU priority below the engine's (content-parse.child.ts
 * `lowerConverterPriority`). `checked` is false off Linux; `ok` is whether every thread of the child runs at it.
 */
export interface NiceReport {
  checked: boolean;
  ok: boolean;
  reason?: string;
}

/** What the child sends: once `ready` (with its canary and priority report), then one reply per request. */
export type ChildMessage = { ready: true; canary?: RlimitCanary; nice?: NiceReport } | ParseReply;

/**
 * Upstream's export strip (from export.service.ts, #716): tables' `<colgroup>` has no Markdown form. editor-ext
 * `htmlToMarkdown` strips it itself for every caller (#145, `lib/ccc/markdown/strip-colgroup.ts`), so this is
 * redundant but harmless (the strip is idempotent); kept so the export composition stays upstream's.
 */
const COLGROUP_RE = /<colgroup[^>]*>[\s\S]*?<\/colgroup>/gim;

/** #716: the export's serialization of one page, in this process. Pure: the real-worker spec compares it in-process. */
export function serializeForExport(json: unknown, format: ParseFormat, maxChars: number): string | null {
  const html = jsonToHtml(json);
  if (html.length > maxChars) return null;
  if (format === 'html') return html;
  const markdown = htmlToMarkdownReleasingDom(html.replace(COLGROUP_RE, ''));
  return markdown.length > maxChars ? null : markdown;
}

/** Nodes in a ProseMirror JSON tree, counting no further than `limit + 1`. */
export function countNodes(json: unknown, limit: number): number {
  let count = 0;
  const stack: unknown[] = [json];
  while (stack.length > 0 && count <= limit) {
    const node = stack.pop() as { content?: unknown } | null;
    if (!node || typeof node !== 'object') continue;
    count++;
    // A loop, not `push(...content)`: spreading a 100k-child array overflows the call stack.
    if (Array.isArray(node.content)) for (const child of node.content) stack.push(child);
  }
  return count;
}

/**
 * Characters in every string of a JSON value (text, attribute values, marks), counting no further than `limit + 1`.
 * The node cap does not bound this: a Markdown reference definition or an `<a href>` around many blocks repeats one
 * long string in every node that uses it. In here those copies share one string; the copy back to the main thread,
 * and everything after it (Yjs, the database, the importers' cheerio passes), duplicates each one.
 */
export function countChars(json: unknown, limit: number): number {
  let count = 0;
  const stack: unknown[] = [json];
  while (stack.length > 0 && count <= limit) {
    const value = stack.pop();
    if (typeof value === 'string') count += value.length;
    else if (Array.isArray(value)) for (const item of value) stack.push(item);
    else if (value && typeof value === 'object') for (const key in value) stack.push((value as Record<string, unknown>)[key]);
  }
  return count;
}

/**
 * A thrown conversion error, as a reply. Deep nesting overflows the parsers' recursion (`depth`); a string past V8's
 * maximum length expanded beyond any cap before it could be counted (`chars`); wiki-v2 issue 1032: an allocation the child's
 * data cap refused (`memory`). Anything else is content that does not convert (`invalid`).
 */
export function classifyThrown(err: unknown): OpResult {
  if (err instanceof RangeError) {
    if (/call stack/i.test(err.message)) return { ok: false, reason: 'too_complex', detail: 'depth' };
    if (/invalid (string|array) length/i.test(err.message)) return { ok: false, reason: 'too_complex', detail: 'chars' };
    if (/array buffer allocation failed|out of memory/i.test(err.message)) {
      return { ok: false, reason: 'too_complex', detail: 'memory' };
    }
  }
  return { ok: false, reason: 'invalid' };
}

/** One built-in conversion (`to-json`, `markdown-to-html`, `serialize`), as a reply without its id. */
export async function convertRequest(req: ParseRequest): Promise<OpResult> {
  try {
    if (req.op === 'serialize') {
      const out = serializeForExport(req.json, req.format, req.maxChars);
      if (out === null) return { ok: false, reason: 'too_complex', detail: 'chars' };
      return { ok: true, result: out };
    }
    if (req.op === 'markdown-to-html') {
      const html = await markdownToHtml(req.content);
      if (html.length > req.maxChars) return { ok: false, reason: 'too_complex', detail: 'chars' };
      return { ok: true, result: html };
    }
    if (req.op !== 'to-json') return { ok: false, reason: 'invalid' };
    const html = req.format === 'markdown' ? await markdownToHtml(req.content) : req.content;
    const json = htmlToJson(html as string);
    const nodes = countNodes(json, req.maxNodes);
    if (nodes > req.maxNodes) return { ok: false, reason: 'too_complex', detail: 'nodes' };
    if (countChars(json, req.maxChars) > req.maxChars) return { ok: false, reason: 'too_complex', detail: 'chars' };
    if (req.page) return { ok: true, result: importPageFromJson(json, req.page), nodes };
    return { ok: true, result: json, nodes };
  } catch (err) {
    return classifyThrown(err);
  }
}
