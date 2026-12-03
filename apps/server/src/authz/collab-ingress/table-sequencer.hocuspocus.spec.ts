import * as Y from 'yjs';
import { TableMap } from '@tiptap/pm/tables';
import { yXmlFragmentToProsemirrorJSON } from '@tiptap/y-tiptap';
import { Hocuspocus } from '@hocuspocus/server';
import { serverSchema } from '../page-write/prelim-content';
import { CollaborationHandler } from '../../collaboration/collaboration.handler';
import { authFrame, DOC_NAME, FakeSocket, step1Frame, syncFrame, SYNC } from './collab-ingress.testkit';
import { COLLAB_LOAD_TRY_LATER_REASON } from './collab-reasons';
import { CollabUpdateGuardExtension } from './collab-update-guard.extension';
import { attachReplicaLog } from './exact-replica-registry';
import { CollabUpdateGuard, COLLAB_REFUSAL_CODE } from './update-guard';
import { SocketLimitLog } from './socket-limit-log';
import { TableSequencer } from './table-sequencer';
import { pageUpdate, rowLengths, square, tableJson, tablesOf, textsOf, yRow } from './table-sequencer.testkit';

/**
 * #999 through a REAL Hocuspocus 4.7.1: the pad runs in the frame's own task, so every store that holds the frame
 * holds the pad (with the default debounce and with `maxDebounce: 0`, whose store starts inside the frame's update
 * event); the old-writer cap at connect and at the first frame; an earlier lifetime's pad echoed back is not refused;
 * and an API write (the real CollaborationHandler direct-write path) ends rectangular and does not grow on repeat.
 */
const TOKENS: Record<string, { id: string; readOnly?: boolean }> = {
  alice: { id: 'alice' },
  bob: { id: 'bob' },
  carol: { id: 'carol' },
  dave: { id: 'dave' },
  reader: { id: 'reader', readOnly: true },
};
const NEW = new Request('http://localhost/?cccEpoch=0&cccTables=1');
const OLD = new Request('http://localhost/?cccEpoch=0');

const settle = async () => {
  for (let i = 0; i < 8; i++) await new Promise((r) => setImmediate(r));
};
const open: Hocuspocus[] = [];
const sockets: FakeSocket[] = [];

const schema = serverSchema();
const rectangular = (doc: Y.Doc) => {
  const node = schema.nodeFromJSON(yXmlFragmentToProsemirrorJSON(doc.getXmlFragment('default')));
  let ok = true;
  node.descendants((n) => {
    if (n.type.name === 'table' && TableMap.get(n).problems) ok = false;
    return n.type.name !== 'table';
  });
  return ok;
};

function server(opts: { seed?: Uint8Array; debounce?: number; maxDebounce?: number } = {}) {
  const seed = opts.seed ?? pageUpdate(square(3));
  const stores: Uint8Array[] = [];
  const limitLines: string[] = [];
  const guard = new CollabUpdateGuard({ mode: 'enforce', logger: { warn: () => undefined }, limitLog: new SocketLimitLog({ warn: () => undefined }) });
  const sequencer = new TableSequencer({ guard, logger: { log: () => undefined, warn: () => undefined } });
  const extension = new CollabUpdateGuardExtension(guard, { tableSequencer: sequencer, limitLog: new SocketLimitLog({ warn: (m) => limitLines.push(m) }) });
  const hp = new Hocuspocus({
    quiet: true,
    debounce: opts.debounce ?? 2_000,
    maxDebounce: opts.maxDebounce ?? 10_000,
    extensions: [
      extension,
      {
        async onAuthenticate(data: any) {
          const who = TOKENS[data.token];
          if (!who) throw new Error('denied');
          if (who.readOnly) data.connectionConfig.readOnly = true;
          return { user: { id: who.id } };
        },
      },
      {
        async onLoadDocument({ document }: { document: Y.Doc }) {
          Y.applyUpdate(document, seed);
          attachReplicaLog(document, seed);
        },
        async onStoreDocument({ document }: { document: Y.Doc }) {
          stores.push(Y.encodeStateAsUpdate(document)); // what the persistence extension encodes and writes
        },
      },
    ],
  } as never);
  open.push(hp);
  const connect = async (token: string, request: Request, ...first: Uint8Array[]) => {
    const sock = new FakeSocket();
    sockets.push(sock);
    sock.connect(hp, request);
    sock.deliver(authFrame(token), ...first);
    await settle();
    return sock;
  };
  const live = () => hp.documents.get(DOC_NAME)! as unknown as Y.Doc;
  return { hp, stores, limitLines, sequencer, extension, connect, live };
}

const docOf = (update: Uint8Array) => {
  const d = new Y.Doc();
  Y.applyUpdate(d, update);
  return d;
};
/** A frame adding a row of `cells` cells (`text` in each) to the first table: everything `live` lacks. */
function addRowFrame(live: Y.Doc, cells: number, prefix: string): Uint8Array {
  const c = new Y.Doc();
  Y.applyUpdate(c, Y.encodeStateAsUpdate(live));
  c.transact(() => {
    const t = tablesOf(c)[0];
    t.insert(t.length, [yRow(cells, prefix)]);
  });
  return Y.encodeStateAsUpdate(c, Y.encodeStateVector(live));
}

beforeEach(() => jest.spyOn(console, 'error').mockImplementation(() => undefined)); // Hocuspocus logs each CLOSE
afterEach(async () => {
  for (const s of sockets.splice(0)) s.close(1000, 'test over');
  await settle();
  for (const hp of open.splice(0)) hp.closeConnections();
  await settle();
  jest.restoreAllMocks();
});

describe('#999 store atomicity: every store that holds the frame holds its pad', () => {
  it.each([
    ['the default debounce', { debounce: 2_000, maxDebounce: 10_000 }],
    ['maxDebounce: 0 (the store starts inside the frame’s update event)', { debounce: 2_000, maxDebounce: 0 }],
  ])('%s', async (_name, cfg) => {
    const s = server(cfg);
    await s.connect('alice', NEW);
    await s.connect('bob', NEW);
    const live = s.live();
    s.stores.length = 0;
    const sock = sockets[0];
    for (let i = 0; i < 5; i++) {
      sock.deliver(syncFrame(addRowFrame(live, 1 + (i % 2), `f${i}.`), SYNC.Update));
      await settle();
    }
    s.hp.flushPendingStores();
    await settle();
    expect(s.sequencer.stats.pads).toBe(5);
    expect(s.stores.length).toBeGreaterThan(0);
    for (const bytes of s.stores) {
      const stored = docOf(bytes);
      expect(rectangular(stored)).toBe(true); // a store with a frame's short row and not its pad would be ragged
    }
    const last = docOf(s.stores[s.stores.length - 1]);
    expect(rowLengths(tablesOf(last)[0])).toEqual([3, 3, 3, 3, 3, 3, 3, 3]);
  });
});

describe('#999 the seeded pad text through the guard', () => {
  it('two editors typing into the same fresh pad cell are both accepted and both texts kept', async () => {
    const s = server();
    const [a, b] = [await s.connect('alice', NEW), await s.connect('bob', NEW)];
    const live = s.live();
    a.deliver(syncFrame(addRowFrame(live, 2, 'z'), SYNC.Update));
    await settle();
    expect(s.sequencer.stats.pads).toBe(1);
    const typeInPad = (text: string, clientID: number) => {
      const c = new Y.Doc();
      Y.applyUpdate(c, Y.encodeStateAsUpdate(live));
      c.clientID = clientID;
      const row = tablesOf(c)[0].get(3) as Y.XmlElement;
      const seeded = ((row.get(2) as Y.XmlElement).get(0) as Y.XmlElement).get(0);
      expect(seeded).toBeInstanceOf(Y.XmlText); // the server's seed: both editors write into it
      c.transact(() => (seeded as Y.XmlText).insert(0, text));
      return Y.encodeStateAsUpdate(c, Y.encodeStateVector(live));
    };
    const [fa, fb] = [typeInPad('AAA', 7001), typeInPad('BBB', 7002)];
    a.deliver(syncFrame(fa, SYNC.Update));
    b.deliver(syncFrame(fb, SYNC.Update));
    await settle();
    expect([...a.closeReasons(), ...b.closeReasons()]).toEqual([]);
    const cell = (tablesOf(live)[0].get(3) as Y.XmlElement).get(2) as Y.XmlElement;
    expect(textsOf(cell as never).join('').split('').sort().join('')).toBe('AAABBB');
  });
});

describe('#999 at most one old-bundle writer per document', () => {
  it('a second writable old connection is refused try-later at connect; readers and fixed editors are not; the slot frees when the holder leaves', async () => {
    const s = server();
    const first = await s.connect('alice', OLD);
    expect(first.closeReasons()).toEqual([]);
    const second = await s.connect('bob', OLD);
    expect(second.closeReasons()).toEqual([COLLAB_LOAD_TRY_LATER_REASON]);
    expect(second.closed).toBeNull(); // only that document's session: the editor itself paces the retry
    const reader = await s.connect('reader', OLD);
    const fixed = await s.connect('carol', NEW);
    expect([reader.closeReasons(), fixed.closeReasons()]).toEqual([[], []]);
    expect(s.limitLines.filter((l) => l.includes('"table_old_writer"'))).toHaveLength(1);
    first.close(1000, 'tab closed');
    await settle();
    const retry = await s.connect('bob', OLD);
    expect(retry.closeReasons()).toEqual([]);
  });

  it('its frames queued before authentication finished are refused at the first frame (nothing applied)', async () => {
    const s = server();
    await s.connect('alice', OLD);
    const live = s.live();
    const before = Y.encodeStateVector(live);
    const queued = await s.connect('bob', OLD, step1Frame(new Y.Doc()), syncFrame(addRowFrame(live, 3, 'q'), SYNC.Update));
    expect(queued.closeReasons()).toEqual([COLLAB_LOAD_TRY_LATER_REASON]);
    expect(s.limitLines.filter((l) => l.includes('"table_old_writer"'))).toHaveLength(1); // refused once, not again at `connected`
    expect(Buffer.from(Y.encodeStateVector(live)).equals(Buffer.from(before))).toBe(true);
  });

  it('while an old writer is connected the server does not pad (it pads itself); once it leaves, the next edit is padded', async () => {
    const s = server();
    const old = await s.connect('alice', OLD);
    const fixed = await s.connect('carol', NEW);
    const live = s.live();
    fixed.deliver(syncFrame(addRowFrame(live, 1, 'x'), SYNC.Update));
    await settle();
    expect(s.sequencer.stats.pads).toBe(0);
    expect(s.sequencer.lastSkip).toBe('old_writer');
    expect(rectangular(live)).toBe(false);
    old.close(1000, 'tab closed');
    await settle();
    fixed.deliver(syncFrame(addRowFrame(live, 3, 'y'), SYNC.Update));
    await settle();
    expect(rectangular(live)).toBe(true);
  });
});

describe('#999 an earlier lifetime’s pad echoed back by a client', () => {
  it('is not refused (no 4422) and adds no column', async () => {
    // lifetime 1: a frame, the server's pad; the client's copy holds both
    const one = server();
    const sock = await one.connect('alice', NEW);
    const live1 = one.live();
    const client = new Y.Doc();
    Y.applyUpdate(client, Y.encodeStateAsUpdate(live1));
    const frame = addRowFrame(live1, 1, 'e');
    const stored = docOf(Y.encodeStateAsUpdate(live1));
    Y.applyUpdate(stored, frame); // what a crash before the pad's store leaves in the row
    sock.deliver(syncFrame(frame, SYNC.Update));
    await settle();
    expect(one.sequencer.stats.pads).toBe(1);
    Y.applyUpdate(client, Y.encodeStateAsUpdate(live1));
    // lifetime 2 loads the row without the pad; the client reconnects and sends what the server lacks
    const two = server({ seed: Y.encodeStateAsUpdate(stored) });
    const again = await two.connect('alice', NEW);
    const live2 = two.live();
    expect(rectangular(live2)).toBe(false);
    const echo = Y.encodeStateAsUpdate(client, Y.encodeStateVector(live2));
    // anti-vacuity: the echo carries lifetime 1's server structs (its pad), at an id lifetime 2 never saw
    expect(Y.decodeUpdate(echo).structs.some((st) => st.id.client === live1.clientID)).toBe(true);
    expect(live2.store.clients.has(live1.clientID)).toBe(false);
    again.deliver(syncFrame(echo, SYNC.Step2));
    await settle();
    expect(again.closeReasons().filter((r) => r.startsWith('ccc:collab-update-refused'))).toEqual([]);
    expect(again.closed?.code).not.toBe(COLLAB_REFUSAL_CODE);
    expect(rectangular(live2)).toBe(true);
    expect(rowLengths(tablesOf(live2)[0])).toEqual([3, 3, 3, 3]);
  });
});

describe('#999 API writes (the CollaborationHandler direct write)', () => {
  const user = { id: 'api-user' } as never;
  const ragged = { type: 'doc', content: [tableJson([['a', 'b', 'c'], ['d'], ['e', 'f']]), { type: 'paragraph', content: [{ type: 'text', text: 'tail' }] }] };

  it('a ragged JSON replace ends rectangular, and repeating it does not grow the table', async () => {
    const s = server();
    const keep = await s.connect('carol', NEW); // keeps the document resident
    const handlers = new CollaborationHandler().getHandlers(s.hp);
    await handlers.updatePageContent(DOC_NAME, { prosemirrorJson: ragged, operation: 'replace', user });
    await settle();
    const live = s.live();
    expect(rectangular(live)).toBe(true);
    expect(rowLengths(tablesOf(live)[0])).toEqual([3, 3, 3]);
    expect(textsOf(tablesOf(live)[0])).toEqual(['a', 'b', 'c', 'd', 'e', 'f']);
    for (let i = 0; i < 3; i++) await handlers.updatePageContent(DOC_NAME, { prosemirrorJson: ragged, operation: 'replace', user });
    await settle();
    expect(rowLengths(tablesOf(live)[0])).toEqual([3, 3, 3]);
    // and the stored row holds the pad (the direct write's own store runs after it)
    expect(rectangular(docOf(s.stores[s.stores.length - 1]))).toBe(true);
    void keep;
  });

  it('the conditional write pads too; an append of a ragged table pads only that table', async () => {
    const s = server();
    await s.connect('carol', NEW);
    const handlers = new CollaborationHandler().getHandlers(s.hp);
    const out = await handlers.conditionalUpdatePageContent(DOC_NAME, { prosemirrorJson: ragged, operation: 'append', user });
    expect(out).toEqual({ applied: true });
    const live = s.live();
    expect(tablesOf(live).map((t) => rowLengths(t))).toEqual([
      [3, 3, 3],
      [3, 3, 3],
    ]);
    expect(rectangular(live)).toBe(true);
  });
});
