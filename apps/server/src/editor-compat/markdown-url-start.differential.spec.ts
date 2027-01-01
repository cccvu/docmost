/**
 * The bare-URL spans the text escape keeps as written (editor-ext `ccc/markdown/literal-escape.ts`, `bareUrlSpans`) are
 * the URLs marked autolinks: a scheme only after no ASCII letter, a `www.` only after a space, `*`, `_`, `~` or `(`.
 * Fork-owned. A seeded sweep against marked's own reading of each text as the escape writes its `*`, `_` and `~`
 * (backslash-escaped), with a control that the sweep holds URL starts marked refuses. The source pins are in
 * markdown-fidelity-literals.spec.ts.
 */
import { createRequire } from 'node:module';
import { URL_AT, bareUrlSpans } from '@docmost/editor-ext/dist/lib/ccc/markdown/literal-escape';

const fromEditorExt = createRequire(require.resolve('@docmost/editor-ext'));
const { Marked } = fromEditorExt('marked');
const reader = new Marked({ breaks: true });
/** Text as a paragraph, its backslashes and delimiters escaped as the text escape writes them. */
const written = (text: string): string => `p ${text.replace(/[\\*_~]/g, '\\$&')}`;

function* inputs(seed: number, count: number, pieces: string[], maxPieces: number) {
  let s = seed;
  const next = () => (s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff) / 0x80000000;
  for (let n = 0; n < count; n++) {
    let text = '';
    const len = 1 + Math.floor(next() * maxPieces);
    for (let k = 0; k < len; k++) text += pieces[Math.floor(next() * pieces.length)];
    yield text;
  }
}

const PIECES = ['a', 'Z', '1', ' ', ' ', '(', ')', '*', '_', '~', '.', '/', '-', 'é', 'http://e.x/', 'HTTPS://e.x',
  'ftp://e.x', 'www.e.x', 'www.', 'http://'];

type Token = { type: string; autolink?: boolean; tokens?: Token[]; items?: Token[] };
/** The links marked autolinks in `tokens`, nested ones included. */
const autolinks = (tokens: Token[]): number =>
  tokens.reduce(
    (n, t) => n + (t.type === 'link' && t.autolink ? 1 : 0) + autolinks(t.tokens ?? []) + autolinks(t.items ?? []),
    0,
  );
/** The spans `bareUrlSpans` keeps that marked's url rule reads as a URL at all. */
const spans = (text: string): number => {
  const found = bareUrlSpans(text);
  let n = 0;
  for (let k = 0; k < found.length; k += 2) {
    URL_AT.lastIndex = found[k];
    if (URL_AT.exec(text) !== null) n++;
  }
  return n;
};

describe('the bare-URL spans are the URLs marked autolinks', () => {
  const texts = [...inputs(1763, 20_000, PIECES, 10)];

  it('20,000 texts: as many spans as autolinks', () => {
    const off = texts.filter((t) => spans(`p ${t}`) !== autolinks(reader.lexer(written(t))));
    expect(off.slice(0, 5)).toEqual([]);
  });

  it('control: the sweep holds URL starts marked refuses after a letter', () => {
    const refused = texts.filter(
      (t) => /[a-zA-Z](?:https?:\/\/|www\.)/i.test(t) && autolinks(reader.lexer(written(t))) === 0,
    );
    expect(refused.length).toBeGreaterThan(200);
    expect(spans('xhttp://e.x/ awww.e.x')).toBe(0);
    expect(spans('1http://e.x/ (www.e.x')).toBe(2);
  });
});
