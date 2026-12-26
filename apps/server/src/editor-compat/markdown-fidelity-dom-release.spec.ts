/**
 * CCC #145 — Markdown round-trip fidelity: no DOM kept after a conversion. Fork-owned.
 * Split from markdown-fidelity.spec.ts by area so no single file holds a jest worker near its heap limit; put new
 * specs in their own file.
 *
 * The rules #145 touched (details, task items, the colgroup strip) keep #699: `htmlToMarkdownReleasingDom` keeps no
 * DOM after it returns, where upstream `htmlToMarkdown` keeps one (the control).
 *
 * Run in CI via the `docmost-authz` job's jest glob (`src/editor-compat`).
 */
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { htmlToMarkdown } from '@docmost/editor-ext';
import { htmlToMarkdownReleasingDom } from './html-to-markdown';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;
/** Heap after a full GC, without yielding to the event loop (see html-to-markdown.spec.ts). */
function heapAfterGc(): number {
  gc();
  gc();
  return process.memoryUsage().heapUsed;
}

describe('the #145 rules keep #699 (no DOM kept after the conversion returns)', () => {
  it('a page of toggles, task lists and header tables keeps no DOM, where htmlToMarkdown keeps one (control)', () => {
    // The rules #145 touched: details (summary + children), task items, the colgroup strip. Each could keep the jsdom
    // alive: a string handed to Turndown (a new JSDOM) or a selector query (nwsapi).
    const p = (i: number) => `<p>word ${i} the of and <strong>bold</strong> <a href="https://e.org/${i}">link</a> text text</p>`;
    const block = (i: number) =>
      i % 3 === 0
        ? `<details><summary data-type="detailsSummary">S ${i}</summary><div data-type="detailsContent">${p(i)}${p(i)}</div></details>`
        : i % 3 === 1
          ? `<ul data-type="taskList"><li data-type="taskItem" data-checked="true"><label><input type="checkbox"></label><div>${p(i)}</div></li></ul>`
          : `<table><colgroup><col><col></colgroup><tbody><tr><th>${p(i)}</th><th>x</th></tr><tr><td>${p(i)}</td><td>y</td></tr></tbody></table>`;
    const html = Array.from({ length: 900 }, (_, i) => block(i)).join('');
    // Ours runs several times so a small per-run retention adds up; the control runs once, because every run of it
    // keeps a whole DOM for the rest of the file. One unmeasured run first, so the converter's one-time lazy state
    // (shared with the control) is not counted as a per-run retention.
    const OURS_RUNS = 4;
    const CONTROL_RUNS = 1;
    htmlToMarkdownReleasingDom(html);

    let before = heapAfterGc();
    for (let i = 0; i < OURS_RUNS; i++) htmlToMarkdownReleasingDom(html);
    const ours = heapAfterGc() - before;

    before = heapAfterGc();
    for (let i = 0; i < CONTROL_RUNS; i++) htmlToMarkdown(html);
    const upstream = heapAfterGc() - before;

    expect(upstream).toBeGreaterThan(CONTROL_RUNS * html.length * 20); // the control really keeps a DOM (anti-vacuity)
    // Per run, as when both ran the same count: one run of ours keeps under a tenth of what one control run keeps.
    expect(ours / OURS_RUNS).toBeLessThan(upstream / CONTROL_RUNS / 10);
  }, 120_000);
});
