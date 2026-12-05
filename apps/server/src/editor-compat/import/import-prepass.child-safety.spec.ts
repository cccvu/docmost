/**
 * wiki-v2 issue 1032 — the import pre-pass is safe to load in the converter CHILD process.
 *
 * The child (content-parse.child.ts) requires `import-prepass` lazily, on the first import op. Everything that module
 * loads runs in a process that must stay small and independent of the engine: it must never load Nest (its HTTP
 * exceptions, its logger, its DI) and never the converter pool (content-parse.service.ts, which would start converter
 * children of its own). A refusal crosses as data (`ImportBoundError` → a `too_complex` reply with `detail` and
 * `limit`), and the engine words the 422 (import-bounds.ts `importBoundMessage`).
 *
 * Loaded in a FRESH node process (module-probe.testkit.ts), as the child loads it.
 */
// `import-formatter` (loaded in process below) pulls the ESM-only `@sindresorhus/slugify`, which jest does not transform.
jest.mock('@sindresorhus/slugify', () => ({ __esModule: true, default: (s: string) => s.toLowerCase() }));

import { childOps } from '../content-parse/content-parse.ops';
import { IMPORT_OP_NAMES } from '../content-parse/converter-protocol';
import { Logger } from '@nestjs/common';
import {
  CONTENT_PARSE_LIMITS,
  ContentParseBusyException,
  ContentParsePool,
  ContentTooComplexException,
} from '../content-parse/content-parse.service';
import { fixtureSpawner, NO_SPARE_NO_BREAKERS } from '../content-parse/content-parse.testkit';
import { IMPORT_PREPASS_OPS } from './import-prepass';
import {
  ImportBoundError,
  importBoundMessage,
  importBoundReply,
  MAX_ATTACHMENT_REFS_PER_PAGE,
} from './import-bounds';
import { packageOf, probeModules, serverRelative } from './module-probe.testkit';

jest.setTimeout(300_000);

/** The engine-only modules the child must never load: the converter pool and what only it uses. */
const ENGINE_ONLY = [
  'editor-compat/content-parse/content-parse.service.ts',
  'editor-compat/content-parse/converter-process.ts',
  'editor-compat/content-parse/conversion-budget.ts',
  'editor-compat/content-parse/import-limits.ts',
  'authz/page-write/op-semaphore.ts',
];

const nestLoads = (files: string[]) => files.filter((f) => packageOf(f)?.startsWith('@nestjs/') || packageOf(f) === 'nestjs-cls');

describe('wiki-v2 issue 1032: the import pre-pass loads in the converter child without Nest or the pool', () => {
  const prepass = probeModules(['editor-compat/import/import-prepass.ts'], ['@nestjs/common', '@nestjs/core']);
  const loaded = prepass.files.map(serverRelative).filter((f): f is string => f !== null);

  it('loads the pre-pass itself (not a vacuous probe)', () => {
    for (const file of [
      'editor-compat/import/import-prepass.ts',
      'editor-compat/import/bounded-html.ts',
      'editor-compat/import/attachment-rewrite.ts',
      'integrations/import/utils/import-formatter.ts',
      'editor-compat/import/import-bounds.ts',
      'editor-compat/import/import-refs.ts',
      'editor-compat/import/import-metadata.ts',
      'editor-compat/import/key-filter.ts',
    ]) {
      expect(loaded).toContain(file);
    }
  });

  it('loads no @nestjs package (and nothing requires one)', () => {
    expect(nestLoads(prepass.files)).toEqual([]);
    expect(prepass.loads).toEqual([]);
  });

  it('loads neither the converter pool nor any engine-only module', () => {
    expect(loaded.filter((f) => ENGINE_ONLY.includes(f))).toEqual([]);
  });

  it('anti-vacuity: the same probe sees Nest and the pool when they ARE loaded', () => {
    const engine = probeModules(['editor-compat/content-parse/import-limits.ts'], ['@nestjs/common']);
    expect(nestLoads(engine.files).length).toBeGreaterThan(0);
    expect(engine.loads.map((l) => serverRelative(l.parent))).toContain('editor-compat/content-parse/import-limits.ts');
    expect(engine.files.map(serverRelative)).toContain('editor-compat/content-parse/content-parse.service.ts');
  });
});

describe('wiki-v2 issue 1032: the op table serves the import ops from import-prepass', () => {
  it('IMPORT_PREPASS_OPS registers exactly the import op names', () => {
    expect(Object.keys(IMPORT_PREPASS_OPS).sort()).toEqual([...IMPORT_OP_NAMES].sort());
  });

  it("the child's lazy loader resolves the ops to it (never the `unavailable` fallback)", async () => {
    const reports: string[] = [];
    const ops = childOps({ NODE_ENV: 'production' }, undefined, (line) => reports.push(line));
    const fmt = await ops['import-format']({ id: 1, op: 'import-format', payload: { html: '<p>a</p>' }, maxChars: 1_000 });
    expect(fmt).toEqual({ ok: true, result: { html: '<html><head></head><body><p>a</p></body></html>' } });
    expect(reports).toEqual([]);
  });

  it('a bound crosses as data: detail and limit, never text; an unknown payload is `invalid`', async () => {
    const reply = await IMPORT_PREPASS_OPS['import-format']!({
      id: 1,
      op: 'import-format',
      payload: { html: '<div>'.repeat(600) },
      maxChars: 1_000_000,
    });
    expect(reply).toEqual({ ok: false, reason: 'too_complex', detail: 'depth' });
    const tooLong = await IMPORT_PREPASS_OPS['import-format']!({ id: 1, op: 'import-format', payload: { html: '<p>abc</p>' }, maxChars: 10 });
    expect(tooLong).toEqual({ ok: false, reason: 'too_complex', detail: 'chars' });
    expect(await IMPORT_PREPASS_OPS['import-format']!({ id: 1, op: 'import-format', payload: { nope: 1 }, maxChars: 10 } as never)).toEqual({
      ok: false,
      reason: 'invalid',
    });
    expect(importBoundReply(new ImportBoundError('attachments', 7))).toEqual({
      ok: false,
      reason: 'too_complex',
      detail: 'attachments',
      limit: 7,
    });
    expect(importBoundReply(new Error('x'))).toBeNull();
  });
});

describe('wiki-v2 issue 1032: the engine words the 422 from the detail and the number', () => {
  it('attachments names the limit; every other detail keeps the generic text', () => {
    const generic = new ContentTooComplexException().getResponse();
    expect(new ContentTooComplexException(importBoundMessage('attachments', MAX_ATTACHMENT_REFS_PER_PAGE)).getResponse()).toEqual({
      code: 'content_too_complex',
      message:
        'An imported page references more than 5,000 attachments on one page, so the import was not applied. ' +
        'Split the page into smaller pages and import it again.',
    });
    for (const detail of ['nodes', 'depth', 'chars'] as const) {
      expect(new ContentTooComplexException(importBoundMessage(detail)).getResponse()).toEqual(generic);
    }
    // a limit that is not a positive integer is never echoed
    expect(importBoundMessage('attachments', Number.NaN)).toContain('5,000');
  });
});

describe('wiki-v2 issue 1032: a child that cannot load the import ops answers 503, logged', () => {
  it('the `unavailable` reply is engine_busy (503) and CONVERTER_OP_UNAVAILABLE, never a 400', async () => {
    const errors: string[] = [];
    jest.spyOn(Logger.prototype, 'error').mockImplementation((m: unknown) => void errors.push(String(m)));
    const { spawn } = fixtureSpawner();
    const pool = new ContentParsePool(
      { ...CONTENT_PARSE_LIMITS, ...NO_SPARE_NO_BREAKERS, budgetCapacityMs: 1e12, budgetRefillMsPerMinute: 1e12 },
      spawn,
      undefined,
      { platform: 'darwin' },
    );
    try {
      const err: any = await pool.runChildOp('import-refs', { script: 'unavailable' }, { principal: 'user:u', waitMs: 5_000 }).catch((e) => e);
      expect(err).toBeInstanceOf(ContentParseBusyException);
      expect(err.getStatus()).toBe(503);
      expect(errors.filter((l) => l.startsWith('CONVERTER_OP_UNAVAILABLE'))).toHaveLength(1);
    } finally {
      await pool.close();
      jest.restoreAllMocks();
    }
  });
});
