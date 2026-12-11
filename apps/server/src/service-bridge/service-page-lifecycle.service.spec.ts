import {
  CamelCasePlugin,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely';
import { ServicePageLifecycleService } from './service-page-lifecycle.service';

/**
 * `lifecycleState` holds at most two pool connections at once, so the platform's bulk move preview (several calls
 * in parallel) leaves room in the engine's pool for everything else. The facts themselves are proven on a real
 * Postgres in `service-page-lifecycle.pg.spec.ts`.
 */
describe('ServicePageLifecycleService connection fan-out', () => {
  const WS = '00000000-0000-4000-8000-000000000100';
  const page = (id: string, parentPageId: string | null) => ({
    id,
    spaceId: 's1',
    parentPageId,
    position: 'a0',
    deletedAt: null,
  });

  /** A Kysely whose fake pool counts checked-out connections; every query yields to the event loop first. */
  const countingDb = () => {
    let held = 0;
    let peak = 0;
    const respond = (q: string): unknown[] => {
      if (q.includes('with recursive anc')) return [{ id: 'p', parentPageId: null, depth: 0, restricted: false }];
      if (q.includes('with recursive d(')) return [{ restricted: false, trashed: false, crossSpace: false, incomplete: false }];
      if (q.includes('order by position')) return [{ position: null }];
      if (q.includes('from pages where id')) return [page('p', 'parent')];
      return [];
    };
    const connection = {
      async executeQuery(compiled: { sql: string }) {
        // The subtree walk is the slow read, so it overlaps every read of the other chain.
        const ticks = compiled.sql.includes('with recursive d(') ? 40 : 3;
        for (let i = 0; i < ticks; i++) await new Promise((r) => setImmediate(r));
        return { rows: respond(compiled.sql) };
      },
      // eslint-disable-next-line require-yield
      async *streamQuery() {
        throw new Error('not supported');
      },
    };
    const driver = {
      async init() {},
      async acquireConnection() {
        held += 1;
        peak = Math.max(peak, held);
        return connection;
      },
      async beginTransaction() {},
      async commitTransaction() {},
      async rollbackTransaction() {},
      async releaseConnection() {
        held -= 1;
      },
      async destroy() {},
    };
    const db = new Kysely<any>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver as any,
        createQueryCompiler: () => new PostgresQueryCompiler(),
        createIntrospector: (d: Kysely<any>) => new PostgresIntrospector(d),
      },
      plugins: [new CamelCasePlugin()],
    });
    return { db, peak: () => peak };
  };

  it.each([
    ['a move preview to a target parent', { targetParentPageId: 'target' }],
    ['a move preview to the space root', { targetParentPageId: null }],
    ['a state read with descendants', {}],
  ])('%s holds at most two pool connections at once', async (_label, extra) => {
    const { db, peak } = countingDb();
    const svc = new ServicePageLifecycleService(db as never, { resolveDefaultWorkspaceId: async () => WS } as never);
    const state = await svc.lifecycleState({ pageId: 'p', ...extra } as never);
    expect(state.pageId).toBe('p');
    expect(state.descendants).toBeDefined();
    expect(peak()).toBe(2);
  });
});
