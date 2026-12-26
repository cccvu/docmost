/**
 * CCC #145 — shared fixtures for the Markdown specs: ProseMirror JSON builders, tree queries and Turndown's jsdom.
 * Test-only (`.testkit.ts`).
 *
 * Imports only the built `@docmost/editor-ext` and server code, never an editor-ext source file: compiling one (outside
 * this tsconfig) adds several hundred MB to ts-jest's whole-server program in every worker.
 */
import { markdownToHtml } from '@docmost/editor-ext';
import { turndownJsdom as resolveTurndownJsdom } from './html-to-markdown';

export type Json = { type: string; attrs?: Record<string, unknown>; content?: Json[]; text?: string; marks?: Json[] };

export const text = (t: string, marks?: Json[]): Json => (marks ? { type: 'text', text: t, marks } : { type: 'text', text: t });
export const para = (...content: Json[]): Json => ({ type: 'paragraph', content });
export const doc = (...content: Json[]): Json => ({ type: 'doc', content });
export const md = (markdown: string): string => markdownToHtml(markdown) as string;

/** Every node of a type in a ProseMirror JSON tree. */
export function findAll(node: Json, type: string, out: Json[] = []): Json[] {
  if (node.type === type) out.push(node);
  for (const child of node.content ?? []) findAll(child, type, out);
  return out;
}
/** The mark types of every text node under `node`, in document order. */
export const marksOf = (node: Json): string[] => findAll(node, 'text').flatMap((t) => (t.marks ?? []).map((m) => m.type));

/** The jsdom that Turndown (through editor-ext) uses: the one `html-to-markdown.ts` resolves. */
export function turndownJsdom(): new (html: string) => {
  window: { document: { getElementById(id: string): any; querySelectorAll(s: string): ArrayLike<unknown> }; close(): void };
} {
  return resolveTurndownJsdom() as unknown as ReturnType<typeof turndownJsdom>;
}
