/**
 * wiki-v2 issue 1032 — the import pre-pass's HTML loader, with a per-document budget.
 *
 * Fork-owned. Runs in the converter child process (`import-prepass.ts`), never on the engine's main thread.
 *
 * `loadImportHtml(html)` is cheerio's `load(html)` with one change: parse5 builds the DOM through a counting wrapper of
 * the same tree adapter cheerio uses by default (`parse5-htmlparser2-tree-adapter`). The tree it builds, and so
 * `$.html()`, is byte-identical. cheerio keeps the adapter in `$`'s options and passes it to every LATER parse made
 * through `$` (`$('<div>')`, `.replaceWith(str)`, `.before(str)`, `.append(str)`, `.html(str)`), so those fragment
 * parses charge the SAME budget as the document itself. A pass that re-parses text it read from the DOM (an attribute
 * whose entities decode to markup, a `.html()` copied into a new element) therefore cannot grow the DOM past the caps.
 *
 * The caps (each past the cap throws `ImportBoundError` with its `detail`; the engine answers 422 `content_too_complex`):
 *   - `maxElements` elements created by the parser: the document's own, the ones parse5 reconstructs (active
 *     formatting elements, adoption agency clones) and every fragment parse's. A fragment parse's scaffolding (parse5's
 *     context `<template>`, its `documentmock` and the fake root `<html>`) is not content and is not charged. (A
 *     bare `<template>` is charged when the next element is created, or at the end of the document's parse; one
 *     ending a later fragment parse with nothing created after it goes uncharged: at most one element.)
 *   - `maxDepth` open elements at once, 512 as browsers bound the DOM tree depth. Counted with parse5's
 *     `onItemPush`/`onItemPop` and reset to 0 at the start of every parse (`createDocument` for a document,
 *     `createElement('documentmock')` for a fragment): parse5 never pops the root elements, so a counter that is not
 *     reset would drift upward by one or two per fragment parse. wiki-v2 issue 1055: parse5 never attaches its
 *     fragment root `documentmock`, while one from the input is attached right after it is created (`appendChild` or,
 *     foster-parented, `insertBefore`), before anything else is created. So an attached `documentmock` undoes the
 *     fragment-parse start (the depth, the count, the fake root `<html>` skip) and is charged like any other element.
 *   - `maxChars` characters created: text (every `insertText`/`insertTextBefore`), comments, and each created
 *     element's attribute names and values (and the ones `adoptAttributes` adds).
 *
 * The loader keeps the DOM work cheap and fails fast; the child process's deadline and memory caps stay the hard bound
 * for everything after the parse (content-parse.service.ts).
 */
import { load, type CheerioAPI } from 'cheerio';
import type { Element, Text } from 'domhandler';
import { adapter as htmlparser2Adapter } from 'parse5-htmlparser2-tree-adapter';
import { IMPORT_LIMITS, ImportBoundError, type ImportBoundDetail, importHtmlBoundDetail } from './import-bounds';

// The refusal is a plain error (import-bounds.ts): this module runs in the converter child, which loads no Nest.
export { ImportBoundError, importHtmlBoundDetail };

export interface ImportHtmlLimits {
  /** Elements the parser may create over the whole document's life (document + every fragment parse). */
  maxElements: number;
  /** Open elements at once during any one parse. */
  maxDepth: number;
  /** Characters the parser may create (text, comments, attribute names and values). */
  maxChars: number;
}

export const IMPORT_HTML_LIMITS: Readonly<ImportHtmlLimits> = Object.freeze({
  maxElements: IMPORT_LIMITS.maxHtmlTags, // 200,000
  maxDepth: 512,
  maxChars: 2 * IMPORT_LIMITS.maxMarkdownHtmlChars, // 16 Mi
});

/** Which cap a refusal hit (`attachments` is the attachment pass's per-page reference cap, attachment-rewrite.ts). */
export type ImportHtmlBoundDetail = ImportBoundDetail;

/** What one loaded document has spent so far (read-only view for logs and specs). */
export interface ImportHtmlBudget {
  readonly elements: number;
  readonly depth: number;
  readonly maxDepthSeen: number;
  readonly chars: number;
  readonly fragmentParses: number;
}

type Adapter = typeof htmlparser2Adapter;
type Attr = { name: string; value: string };

const budgets = new WeakMap<CheerioAPI, ImportHtmlBudget>();

/** The budget of a document loaded with `loadImportHtml`, or undefined for any other `$`. */
export function importHtmlBudget($: CheerioAPI): ImportHtmlBudget | undefined {
  return budgets.get($);
}

const HTML_NS = 'http://www.w3.org/1999/xhtml';

/** The counting tree adapter: htmlparser2's adapter, with every node-creating call charged to `budget`. */
type MutableBudget = { -readonly [K in keyof ImportHtmlBudget]: ImportHtmlBudget[K] };

function countingAdapter(limits: ImportHtmlLimits, budget: MutableBudget): { adapter: Adapter; flush: () => void } {
  const base = htmlparser2Adapter;

  // parse5's fragment parser creates its context `<template>` (cheerio passes no context) and then `documentmock`;
  // a bare HTML `<template>` is charged only once the next element shows it was not that context.
  let pendingBareTemplate = false;
  // The fake root `<html>` parse5 inserts right after `documentmock`.
  let skipNextRootHtml = false;
  // The `documentmock` just created, with the state its fragment-parse start replaced: undone if it is attached (an
  // element from the input). Cleared by the next element or document created.
  let startedBy: {
    el: Element;
    attrs: Attr[];
    depth: number;
    pendingBareTemplate: boolean;
    skipNextRootHtml: boolean;
  } | null = null;

  const chargeElement = (): void => {
    budget.elements++;
    if (budget.elements > limits.maxElements) throw new ImportBoundError('nodes');
  };
  const chargeChars = (n: number): void => {
    budget.chars += n;
    if (budget.chars > limits.maxChars) throw new ImportBoundError('chars');
  };
  const attrChars = (attrs: readonly Attr[]): number => {
    let n = 0;
    for (let i = 0; i < attrs.length; i++) n += attrs[i].name.length + attrs[i].value.length;
    return n;
  };

  // An attached `documentmock` came from the input: restore what its creation reset, and charge it.
  const attached = (node: unknown): void => {
    if (startedBy === null || node !== startedBy.el) return;
    const saved = startedBy;
    startedBy = null;
    budget.depth = saved.depth;
    budget.fragmentParses--;
    skipNextRootHtml = saved.skipNextRootHtml;
    if (saved.pendingBareTemplate) chargeElement(); // the `<template>` before it was not a fragment context
    chargeElement();
    chargeChars(attrChars(saved.attrs));
  };

  const adapter = {
    ...base,
    createDocument() {
      startedBy = null;
      budget.depth = 0;
      pendingBareTemplate = false;
      skipNextRootHtml = false;
      return base.createDocument();
    },
    createElement(tagName: string, namespaceURI: Parameters<Adapter['createElement']>[1], attrs: Attr[]): Element {
      startedBy = null;
      if (tagName === 'documentmock') {
        // A fragment parse starts: its context template was scaffolding, and the depth starts over.
        const saved = { depth: budget.depth, pendingBareTemplate, skipNextRootHtml };
        pendingBareTemplate = false;
        skipNextRootHtml = true;
        budget.depth = 0;
        budget.fragmentParses++;
        const el = base.createElement(tagName, namespaceURI, attrs as any);
        startedBy = { el, attrs, ...saved };
        return el;
      }
      if (skipNextRootHtml) {
        skipNextRootHtml = false;
        if (tagName === 'html' && attrs.length === 0) return base.createElement(tagName, namespaceURI, attrs as any);
      }
      if (pendingBareTemplate) {
        pendingBareTemplate = false;
        chargeElement();
      }
      if (tagName === 'template' && namespaceURI === HTML_NS && attrs.length === 0) {
        pendingBareTemplate = true;
      } else {
        chargeElement();
        chargeChars(attrChars(attrs));
      }
      return base.createElement(tagName, namespaceURI, attrs as any);
    },
    createCommentNode(data: string) {
      chargeChars(data.length);
      return base.createCommentNode(data);
    },
    insertText(parentNode, text: string) {
      chargeChars(text.length);
      base.insertText(parentNode, text);
    },
    // Foster parenting inserts before an open <table>, which is its parent's LAST child: upstream's adapter finds the
    // reference with `indexOf` from the front, O(siblings) per insert, so 100k fostered nodes took ~5 s. A node is in
    // its parent's children once, so `lastIndexOf` finds the same index, from the end.
    appendChild(parentNode, newNode) {
      attached(newNode);
      base.appendChild(parentNode, newNode);
    },
    insertBefore(parentNode, newNode, referenceNode) {
      attached(newNode);
      const insertionIdx = parentNode.children.lastIndexOf(referenceNode);
      const { prev } = referenceNode;
      if (prev) {
        prev.next = newNode;
        newNode.prev = prev;
      }
      referenceNode.prev = newNode;
      newNode.next = referenceNode;
      parentNode.children.splice(insertionIdx, 0, newNode);
      newNode.parent = parentNode;
    },
    // parse5's adoption agency detaches children from the END of a parent; upstream's adapter finds the index with
    // `indexOf` from the front, O(siblings) per detach. Check the last slot first, then relink exactly as upstream.
    detachNode(node) {
      if (node.parent) {
        const siblings = node.parent.children;
        const idx = siblings[siblings.length - 1] === node ? siblings.length - 1 : siblings.indexOf(node);
        const { prev, next } = node;
        node.prev = null;
        node.next = null;
        if (prev) prev.next = next;
        if (next) next.prev = prev;
        siblings.splice(idx, 1);
        node.parent = null;
      }
    },
    insertTextBefore(parentNode, text: string, referenceNode) {
      chargeChars(text.length);
      const prevNode = parentNode.children[parentNode.children.lastIndexOf(referenceNode) - 1];
      if (prevNode && prevNode.type === 'text') {
        // domhandler's isText
        (prevNode as Text).data += text;
      } else {
        adapter.insertBefore(parentNode, base.createTextNode(text), referenceNode);
      }
    },
    adoptAttributes(recipient, attrs: Attr[]) {
      let n = 0;
      for (let i = 0; i < attrs.length; i++) {
        if (recipient.attribs[attrs[i].name] === undefined) n += attrs[i].name.length + attrs[i].value.length;
      }
      chargeChars(n);
      base.adoptAttributes(recipient, attrs as any);
    },
    onItemPush() {
      budget.depth++;
      if (budget.depth > budget.maxDepthSeen) budget.maxDepthSeen = budget.depth;
      if (budget.depth > limits.maxDepth) throw new ImportBoundError('depth');
    },
    onItemPop() {
      budget.depth--;
    },
  } as Adapter;
  // A bare `<template>` that was the last element a parse created is still pending: charge it.
  const flush = (): void => {
    if (pendingBareTemplate) {
      pendingBareTemplate = false;
      chargeElement();
    }
  };
  return { adapter, flush };
}

/**
 * cheerio's `load(html)` (a whole document), with the per-document budget described above. Throws
 * `ImportBoundError` past a cap, from this call or from any later parse made through the returned `$`.
 */
export function loadImportHtml(html: string, limits: Partial<ImportHtmlLimits> = {}): CheerioAPI {
  const effective: ImportHtmlLimits = { ...IMPORT_HTML_LIMITS, ...limits };
  const budget: MutableBudget = { elements: 0, depth: 0, maxDepthSeen: 0, chars: 0, fragmentParses: 0 };
  const { adapter, flush } = countingAdapter(effective, budget);
  const $ = load(html, { treeAdapter: adapter });
  flush();
  budgets.set($, budget);
  return $;
}
