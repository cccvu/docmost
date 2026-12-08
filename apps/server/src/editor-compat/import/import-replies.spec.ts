// `p-limit` is ESM-only and jest does not transform it: a small limiter with the same contract.
jest.mock('p-limit', () => ({
  __esModule: true,
  default: () => async <T>(task: () => Promise<T>): Promise<T> => task(),
}));

import { Logger } from '@nestjs/common';
import { v4, v7 } from 'uuid';
import { ImportAttachmentService } from '../../integrations/import/services/import-attachment.service';
import { importTaskError } from '../content-parse/import-limits';
import {
  checkAttachmentsReply,
  maxImportUploads,
  checkFormatReply,
  checkMetadataReply,
  checkPageReply,
  checkRefsReply,
  DRAWIO_SVG_FILE_NAME,
  ImportReplyError,
} from './import-replies';

/**
 * wiki-v2 issue 1032: the engine checks every converter reply for an import before acting on it (import-replies.ts).
 * A reply naming a file the engine did not send, a storage key of its own, an id that is not a fresh UUIDv7, a
 * backlink the page cannot have, or anything past the bounds the engine set, is refused (500, logged
 * IMPORT_REPLY_INVALID), and nothing of it is used.
 */

let logged: string[] = [];
beforeEach(() => {
  logged = [];
  jest.spyOn(Logger.prototype, 'error').mockImplementation((m: unknown) => void logged.push(String(m)));
});
afterEach(() => jest.restoreAllMocks());

function refusal(fn: () => unknown): ImportReplyError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(ImportReplyError);
    return err as ImportReplyError;
  }
  throw new Error('expected a refusal');
}

const SENT = {
  candidates: [
    ['a.png', '/x/a.png'],
    ['d/flow.drawio', '/x/d/flow.drawio'],
    ['d/flow.png', '/x/d/flow.png'],
  ] as Array<[string, string]>,
  attachmentFolder: 'ws-1/files',
  pageAttachments: [{}, {}],
  attachmentIds: Array.from({ length: 7 }, () => v7()), // maxImportUploads(3, 2)
  maxChars: 100,
  maxLinkTargets: 10,
};

function goodReply() {
  const [id, svg] = SENT.attachmentIds;
  return {
    html: '<p>ok</p>',
    uploads: [
      { kind: 'file', abs: '/x/a.png', storageFilePath: 'ignored', attachmentId: id, fileNameWithExt: 'a.png', ext: '.PNG' },
      { kind: 'drawio-svg', drawioAbs: '/x/d/flow.drawio', pngAbs: '/x/d/flow.png', storageFilePath: 'ignored', attachmentId: svg, fileName: DRAWIO_SVG_FILE_NAME },
    ],
    linkTargets: ['docs/b.md'],
    candidateAliases: [['d/alias.png', '/x/d/flow.png']],
    warnings: { malformedPaths: 0, drawioUnreadable: 1, sizeUnreadable: 0 },
  };
}

describe('import-attachments replies', () => {
  it('the engine mints one id per upload a page may plan', () => {
    expect(maxImportUploads(3, 2)).toBe(SENT.attachmentIds.length);
  });

  it('a good reply passes; the storage keys are the engine’s own, whatever the child wrote', () => {
    const reply = goodReply();
    reply.uploads[0].storageFilePath = '../../../etc/elsewhere';
    const out = checkAttachmentsReply(reply, SENT);
    expect(out.uploads.map((u) => u.storageFilePath)).toEqual([
      `ws-1/files/${reply.uploads[0].attachmentId}/a.png`,
      `ws-1/files/${reply.uploads[1].attachmentId}/${DRAWIO_SVG_FILE_NAME}`,
    ]);
    expect(out.candidateAliases).toEqual([['d/alias.png', '/x/d/flow.png']]);
    expect(out.linkTargets).toEqual(['docs/b.md']);
    expect(logged).toEqual([]);
  });

  const cases: Array<[string, string, (r: any) => void]> = [
    ['a file the engine did not send', 'file', (r) => (r.uploads[0].abs = '/etc/passwd')],
    ['a Draw.io file the engine did not send', 'file', (r) => (r.uploads[1].drawioAbs = '/x/other.drawio')],
    ['a Draw.io preview the engine did not send', 'file', (r) => (r.uploads[1].pngAbs = '/x/other.png')],
    ['an alias to a file the engine did not send', 'aliases', (r) => (r.candidateAliases[0][1] = '/etc/passwd')],
    ['more aliases than page attachments', 'aliases', (r) => r.candidateAliases.push(['k', '/x/a.png'], ['k2', '/x/a.png'])],
    ['an id that is not a UUIDv7', 'attachment-id', (r) => (r.uploads[0].attachmentId = v4())],
    ['an id with a path in it', 'attachment-id', (r) => (r.uploads[0].attachmentId = '../x')],
    ['the same id twice', 'attachment-id', (r) => (r.uploads[1].attachmentId = r.uploads[0].attachmentId)],
    // wiki-v2 issue 1032 review: a fresh UUIDv7 the engine did not mint for this page
    ['an id the engine did not send', 'attachment-id', (r) => (r.uploads[0].attachmentId = v7())],
    ['a file name with a separator', 'file-name', (r) => (r.uploads[0].fileNameWithExt = '../a.png')],
    ['a file name that is a dot segment', 'file-name', (r) => ((r.uploads[0].fileNameWithExt = '..'), (r.uploads[0].ext = ''))],
    ['a file name with a NUL', 'file-name', (r) => (r.uploads[0].fileNameWithExt = 'a\u0000.png')],
    ['an extension the name does not end with', 'file-ext', (r) => (r.uploads[0].ext = '.exe')],
    ['a Draw.io upload under another name', 'file-name', (r) => (r.uploads[1].fileName = 'x.svg')],
    ['an unknown upload kind', 'upload-kind', (r) => (r.uploads[0].kind = 'other')],
    ['more uploads than entries sent', 'uploads', (r) => r.uploads.push(...Array.from({ length: 10 }, () => ({ ...r.uploads[0], attachmentId: v7() })))],
    ['HTML past the cap', 'html', (r) => (r.html = 'x'.repeat(101))],
    ['HTML that is not a string', 'html', (r) => (r.html = { toString: () => 'x' })],
    ['a link target that is not a string', 'link-targets', (r) => (r.linkTargets = [1])],
    ['more link targets than the bound', 'link-targets', (r) => (r.linkTargets = Array.from({ length: 11 }, (_, i) => `t${i}`))],
    ['a negative count', 'warnings', (r) => (r.warnings.sizeUnreadable = -1)],
    ['no reply object', 'shape', (r) => Object.keys(r).forEach((k) => delete r[k])],
  ];

  it.each(cases)('refuses %s (%s), and logs the check, never content', (_label, check, mutate) => {
    const reply = goodReply();
    mutate(reply);
    const input = Object.keys(reply).length === 0 ? null : reply;
    const err = refusal(() => checkAttachmentsReply(input, SENT));
    expect(err.check).toBe(check);
    expect(err.getStatus()).toBe(500);
    expect(logged).toEqual([`IMPORT_REPLY_INVALID op=import-attachments reason=${check}: refused`]);
  });
});

describe('import-refs, import-format and imported-page replies', () => {
  it('refs: a list of strings within the bound', () => {
    expect(checkRefsReply({ keys: ['a', 'b'] }, 2)).toEqual(['a', 'b']);
    expect(refusal(() => checkRefsReply({ keys: ['a', 'b', 'c'] }, 2)).check).toBe('keys');
    expect(refusal(() => checkRefsReply({ keys: [{}] }, 2)).check).toBe('keys');
    expect(refusal(() => checkRefsReply(['a'], 2)).check).toBe('shape');
  });

  const zip = { sourcePageId: 'P', workspaceId: 'w', targetPageIds: new Set(['A', 'B']) };
  const link = (over: object = {}) => ({ sourcePageId: 'P', targetPageId: 'A', workspaceId: 'w', ...over });

  it('format: backlinks only from this page, to the pages sent, in this workspace', () => {
    expect(checkFormatReply({ html: '<p/>', backlinks: [link()], pageIcon: '📄' }, { maxChars: 10, zip })).toEqual({
      html: '<p/>',
      backlinks: [link()],
      pageIcon: '📄',
    });
    for (const bad of [link({ sourcePageId: 'Q' }), link({ targetPageId: 'Z' }), link({ workspaceId: 'v' })]) {
      expect(refusal(() => checkFormatReply({ html: '<p/>', backlinks: [bad] }, { maxChars: 10, zip })).check).toBe('backlinks');
    }
    expect(refusal(() => checkFormatReply({ html: '<p/>', backlinks: [link(), link(), link()] }, { maxChars: 10, zip })).check).toBe('backlinks');
    expect(refusal(() => checkFormatReply({ html: '<p/>', pageIcon: 5 }, { maxChars: 10, zip })).check).toBe('page-icon');
    expect(refusal(() => checkFormatReply({ html: 'x'.repeat(11) }, { maxChars: 10 })).check).toBe('html');
    // a single-file reply carries no backlinks
    expect(checkFormatReply({ html: '<p/>', backlinks: [link()] }, { maxChars: 10 })).toEqual({ html: '<p/>', backlinks: [] });
  });

  it('imported page: the Yjs bytes copied into a Buffer only within the cap', () => {
    const page = { title: 'T', content: { type: 'doc', content: [] }, textContent: 'hi', ydoc: new Uint8Array([1, 2, 3]) };
    const out = checkPageReply(page, { maxYdocBytes: 3, maxTextChars: 2 });
    expect(Buffer.isBuffer(out.ydoc)).toBe(true);
    expect([...out.ydoc]).toEqual([1, 2, 3]);
    expect(refusal(() => checkPageReply(page, { maxYdocBytes: 2, maxTextChars: 2 })).check).toBe('ydoc');
    expect(refusal(() => checkPageReply({ ...page, ydoc: [1, 2] }, { maxYdocBytes: 3, maxTextChars: 2 })).check).toBe('ydoc');
    expect(refusal(() => checkPageReply({ ...page, textContent: 'abc' }, { maxYdocBytes: 3, maxTextChars: 2 })).check).toBe('text');
    expect(refusal(() => checkPageReply({ ...page, title: 3 }, { maxYdocBytes: 3, maxTextChars: 2 })).check).toBe('title');
    expect(refusal(() => checkPageReply({ ...page, content: { type: 'x' } }, { maxYdocBytes: 3, maxTextChars: 2 })).check).toBe('content');
  });

  it('metadata: null for no metadata, else flat key/icon/position triples within the bound', () => {
    expect(checkMetadataReply({ docmost: false }, 2)).toBeNull();
    expect(checkMetadataReply({ docmost: true, entries: [] }, 2)).toEqual([]);
    const two = ['a.md', '📄', 'a0', 'b.md', null, null];
    expect(checkMetadataReply({ docmost: true, entries: two }, 2)).toEqual(two);
  });

  it.each([
    ['not an object', ['a', null, null], 'shape'],
    ['docmost not a boolean', { docmost: 1, entries: [] }, 'shape'],
    ['entries not a list', { docmost: true, entries: 'a,b,c' }, 'entries'],
    ['entries not whole triples', { docmost: true, entries: ['a', null] }, 'entries'],
    ['past the entry bound', { docmost: true, entries: ['a', null, null, 'b', null, null, 'c', null, null] }, 'entries'],
    ['a key that is not a string', { docmost: true, entries: [5, null, null] }, 'entries'],
    ['a null key', { docmost: true, entries: [null, null, null] }, 'entries'],
    ['an icon that is not a string or null', { docmost: true, entries: ['a', {}, null] }, 'entries'],
    ['a position that is not a string or null', { docmost: true, entries: ['a', null, 7] }, 'entries'],
  ])('metadata: refuses %s', (_name, reply, check) => {
    expect(refusal(() => checkMetadataReply(reply, 2)).check).toBe(check);
    expect(logged.some((m) => m.includes('IMPORT_REPLY_INVALID op=import-metadata'))).toBe(true);
  });
});

describe('the attachment service fails closed on a bad reply', () => {
  it('nothing is uploaded, and the zip task names the page', async () => {
    const uploads: string[] = [];
    const svc = new ImportAttachmentService(
      { uploadStream: async (p: string) => void uploads.push(p) } as any,
      { insertInto: () => ({ values: () => ({ execute: async () => undefined }) }) } as any,
      { add: async () => undefined } as any,
    );
    svc.runImportRefs = async () => ({ keys: ['a.png'] });
    svc.runImportAttachments = async () => ({
      ...goodReply(),
      uploads: [{ kind: 'file', abs: '/etc/passwd', storageFilePath: 'x', attachmentId: v7(), fileNameWithExt: 'p', ext: '' }],
      candidateAliases: [],
    });
    const err = await svc
      .rewriteAttachments({
        html: '<img src="a.png">',
        pageRelativePath: 'page.html',
        extractDir: '/x',
        pageId: 'p',
        fileTask: { workspaceId: 'ws-1' } as any,
        attachmentCandidates: new Map([['a.png', '/x/a.png']]),
      })
      .catch((e) => e);
    expect(err).toBeInstanceOf(ImportReplyError);
    expect(uploads).toEqual([]);
    expect(importTaskError(err, { file: 'page.html', logger: { error: () => undefined } }).message).toBe(
      'Import failed: page.html: The import could not be processed.',
    );
  });

  it('wiki-v2 issue 1055: the refusal carries a code, as every other import refusal does', () => {
    const err = new ImportReplyError('import-format', 'html');
    expect(err.getStatus()).toBe(500);
    expect(err.getResponse()).toEqual({ message: 'The import could not be processed.', code: 'import_reply_invalid' });
    expect(err.message).toBe('The import could not be processed.');
  });
});
