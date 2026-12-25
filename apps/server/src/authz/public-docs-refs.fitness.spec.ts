/**
 * Fitness function: the fork's published docs and examples cite no bare issue number.
 *
 * GitHub links a bare `#123` to the repository that renders it, so a number that belongs to another tracker points
 * a reader at an unrelated issue. A reference is written `cccvu/docmost#N` or `docmost/docmost#N`; anything else is
 * said in words. Markdown in-page anchors (`](#1-setup)`) are not references.
 *
 * Run in CI via the `docmost-authz` job's jest roots (`src/authz`).
 */
import { readdirSync, readFileSync } from 'fs';
import { join, relative, resolve, sep } from 'path';

const REPO_ROOT = resolve(__dirname, '../../../..');
const ROOTS = ['docs', 'examples'];
const ANCHOR = /\]\(#[^)\s]*\)/g;
const BARE_REF = /(?<!\b(?:cccvu|docmost)\/docmost)#\d+/g;

const walk = (dir: string, out: string[]): string[] => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules') walk(full, out);
    } else {
      out.push(full);
    }
  }
  return out;
};

const bareRefs = (rel: string, text: string): string[] =>
  text
    .split('\n')
    .flatMap((line, i) =>
      (line.replace(ANCHOR, ']()').match(BARE_REF) ?? []).map(
        (ref) => `${rel}:${i + 1} ${ref}`,
      ),
    );

describe('published docs and examples cite no bare issue number', () => {
  const files = ROOTS.flatMap((root) => walk(join(REPO_ROOT, root), [])).map(
    (full) => relative(REPO_ROOT, full).split(sep).join('/'),
  );

  it('no file under docs/ or examples/ has one', () => {
    expect(
      files.flatMap((rel) =>
        bareRefs(rel, readFileSync(join(REPO_ROOT, rel), 'utf8')),
      ),
    ).toEqual([]);
  });

  it('is not vacuous: it reads the contracts and the reference stub', () => {
    expect(files).toEqual(
      expect.arrayContaining([
        'docs/integrations/authorization/README.md',
        'docs/integrations/authorization/service-bridge.openapi.json',
        'examples/integrations/authorization-stub/server.mjs',
      ]),
    );
  });

  it.each([
    '(#12)',
    'see other-name #12.',
    '"description": "#12: x"',
    'x/docmost#12',
    'notcccvu/docmost#12',
    'acme/tracker#12',
    'tracker #12',
  ])('flags %j', (text) => {
    expect(bareRefs('f', text)).toEqual(['f:1 #12']);
  });

  it.each([
    'cccvu/docmost#12',
    'docmost/docmost#12',
    '[setup](#1-setup)',
    '## 1. Setup',
    '"$ref": "#/components/schemas/Version"',
  ])('allows %j', (text) => {
    expect(bareRefs('f', text)).toEqual([]);
  });
});
