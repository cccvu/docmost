import { UserSessionRepo } from '@docmost/db/repos/session/user-session.repo';
import { PageRepo } from '@docmost/db/repos/page/page.repo';
import { spyKysely } from '../../service-bridge/kysely-spy.testkit';

/**
 * CCC authorization integration test (wiki-v2 #751, PR 972 review C3).
 *
 * The live-access sweep answers `isSessionLive`'s `findActiveById(id)` from ONE `findActiveByUser(user, workspace)`
 * per user, and a user's pages from ONE `findManyByIds(ids)`, so a user costs three reads however many connections
 * it holds. That is only sound while the batched queries select what the per-id ones the connect path uses select:
 *   - sessions: the same active predicate (not expired, not revoked); the user and workspace filter is the match
 *     `isSessionLive` applies to the row anyway;
 *   - pages: no `deletedAt` filter (a trashed page must come back, read-only) and no workspace filter, when called
 *     without options as the sweep does.
 * Both repos are upstream-owned: an upstream bump that changes either query's predicate, or adds a limit, an offset or
 * anything else after it, reds here.
 */
describe('live-access sweep batch reads match the per-id reads (#751)', () => {
  const where = (sql: string) => sql.slice(sql.indexOf(' where ')).replace(/ order by .*$/, '');

  it('findActiveByUser has exactly findActiveById\'s active predicate, plus the user and workspace match', async () => {
    const spy = spyKysely(() => []);
    const repo = new UserSessionRepo(spy.db);
    await repo.findActiveById('s1');
    await repo.findActiveByUser('u1', 'w1');
    const [byId, byUser] = spy.calls.map((c) => where(c.sql));
    expect(byId).toBe(' where "id" = $1 and "expires_at" > $2 and "revoked_at" is null');
    expect(byUser).toBe(
      ' where "user_id" = $1 and "workspace_id" = $2 and "expires_at" > $3 and "revoked_at" is null',
    );
    expect(spy.calls[1].sql).toMatch(/^select \* from "user_sessions"/);
    // the whole tail too: a `limit` would read a user's sessions past it as ended (closed every sweep)
    expect(spy.calls[1].sql).toMatch(/ order by "last_active_at" desc$/);
    for (const c of spy.calls) expect(c.sql).not.toMatch(/\blimit\b|\boffset\b/i);
  });

  it('findManyByIds (no options) filters nothing findById does not: trashed pages and every workspace come back', async () => {
    const spy = spyKysely(() => []);
    const repo = new PageRepo(spy.db, {} as never, { emit: () => true } as never);
    const id = '00000000-0000-4000-8000-000000000751'; // a uuid: findById reads by id (a slug reads by slug_id)
    await repo.findById(id);
    await repo.findManyByIds([id, '00000000-0000-4000-8000-000000000752']);
    const [byId, many] = spy.calls.map((c) => where(c.sql));
    expect(byId).toBe(' where "id" = $1');
    expect(many).toBe(' where "id" in ($1, $2)');
    // the fields the sweep reads are selected by both, and nothing cuts the batch short
    for (const c of spy.calls) {
      expect(c.sql).toMatch(/"space_id"/);
      expect(c.sql).toMatch(/"deleted_at"/);
      expect(c.sql).not.toMatch(/\blimit\b|\boffset\b/i);
    }
    expect(spy.calls[1].sql).toMatch(/ where "id" in \(\$1, \$2\)$/); // nothing after the id list
  });
});
