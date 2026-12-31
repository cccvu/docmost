/**
 * CCC #1624 — the Markdown round trip the mark-run specs check, read back by the real reader (`markdownToHtml`, then
 * `htmlToJson`). Test-only (`.testkit.ts`); markdown-mark-runs.spec.ts keeps its own copy.
 */
import { htmlToJson, jsonToMarkdown } from '../collaboration/collaboration.util';
import { htmlToMarkdownReleasingDom } from './html-to-markdown';
import { type Json, findAll, md } from './markdown-fixtures.testkit';

export const read = (markdown: string): Json => htmlToJson(md(markdown)) as Json;

/** No comment reads back but the writer's own `<!---->`. */
export const noStrayComment = (markdown: string): void =>
  expect(md(markdown).replace(/<!---->/g, '')).not.toMatch(/<!--|&lt;!--/);

/**
 * Each paragraph's and heading's text (a hard break as a newline) and the marks of each run of non-space characters,
 * sorted (a link with its href). A space at a mark's edge is written outside it (CCC #1502), so a space's marks are not
 * compared.
 */
export const paragraphs = (page: Json): string[] =>
  [...findAll(page, 'paragraph'), ...findAll(page, 'heading')]
    .map((p) => {
      let text = '';
      const runs: string[] = [];
      for (const n of p.content ?? []) {
        const value = n.type === 'text' ? n.text! : n.type === 'hardBreak' ? '\n' : `[${n.type}]`;
        text += value;
        const marks = (n.marks ?? [])
          .map((m) => (m.type === 'link' ? `link=${m.attrs!.href as string}` : m.type))
          .sort()
          .join(',');
        for (const word of value.split(/\s+/).filter(Boolean)) {
          const key = `[${marks}]`;
          const last = runs[runs.length - 1];
          if (last?.endsWith(key)) runs[runs.length - 1] = last.slice(0, -key.length) + word + key;
          else runs.push(word + key);
        }
      }
      return JSON.stringify([text, runs]);
    })
    // A table reads back with an empty paragraph on each side.
    .filter((p) => p !== '["",[]]');

/**
 * `html` is written as `markdown` (by the engine path, or with `direct` by Turndown on `html` itself), and three round
 * trips (`markdownToHtml`, `htmlToJson`, export) read back `expected` (by default `html`) each time and write `later` (by
 * default `markdown`; with `direct`, the engine's first export) each time.
 */
export const expectRoundTrip = (
  html: string,
  markdown: string,
  { expected = html, direct = false, later }: { expected?: string; direct?: boolean; later?: string } = {},
): void => {
  const want = paragraphs(htmlToJson(expected) as Json);
  const written = [direct ? htmlToMarkdownReleasingDom(html) : jsonToMarkdown(htmlToJson(html))];
  for (let pass = 0; pass < 3; pass++) {
    noStrayComment(written[pass]);
    const current = read(written[pass]);
    expect(paragraphs(current)).toEqual(want);
    written.push(jsonToMarkdown(current));
  }
  expect(written[0]).toBe(markdown);
  const rest = written.slice(1);
  expect(rest).toEqual(rest.map(() => later ?? (direct ? rest[0] : markdown)));
};

/**
 * Every paragraph of `html` (one document, so a few conversions cover a whole matrix) reads back with its text and
 * marks over three direct round trips; returns the names of the paragraphs that do not, and the Markdown written.
 */
export const matrixMisreads = (names: string[], html: string): { wrong: string[]; written: string[] } => {
  const want = paragraphs(htmlToJson(html) as Json);
  expect(want).toHaveLength(names.length);
  const written = [htmlToMarkdownReleasingDom(html)];
  const wrong = new Set<string>();
  for (let pass = 0; pass < 3; pass++) {
    noStrayComment(written[pass]);
    const page = read(written[pass]);
    const got = paragraphs(page);
    names.forEach((name, i) => {
      if (got[i] !== want[i]) wrong.add(name);
    });
    written.push(jsonToMarkdown(page));
  }
  return { wrong: [...wrong], written };
};
