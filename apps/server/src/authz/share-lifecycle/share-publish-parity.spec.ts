import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { PageAccessService } from '../../core/page/page-access/page-access.service';
import SpaceAbilityFactory from '../../core/casl/abilities/space-ability.factory';
import { PdpSpaceMemberRepo } from '../pdp-space-member.repo';
import { PdpPagePermissionRepo } from '../pdp-page-permission.repo';
import { spyKysely } from '../../service-bridge/kysely-spy.testkit';
import { SharePublishGate } from './share-publish.gate';

/**
 * Share publish parity — NOT upstream Docmost code.
 *
 * `SharePublishGate` decides on PDP answers alone, while the route's own edit check (`PageAccessService.validateCanEdit`
 * over the PDP-backed repos) can fall back to the space role on the space the page's row is in now. This drives the
 * SAME facts through both, the real engine check over the real repos and the real gate, over a fake PDP:
 *  - with no `share` anywhere, every case the engine lets edit is a 403 from the gate (the gate is never the weaker
 *    check);
 *  - with `share` on the page and its row's space, every case the engine lets edit passes the gate (no over-refusal).
 * Placement: `placed` (the PDP knows the page in its row's space), `unplaced` (new or re-parented, not projected: the
 * page legs are false, the lineage comes from the fork's rows) and `midMove` (a cross-space move the PDP has not
 * projected: the page legs describe the OLD space, where the caller may edit and share). The fake PDP answers `true`
 * for any permission it does not model, so a new PDP-keyed pass path in the gate goes red here.
 * Blind spot: the lineage is a one-row stub, so facts only the database holds are proved in share-publish.pg.spec.ts.
 */

const USER = '11111111-1111-4111-8111-111111111111';
const PAGE = '33333333-3333-4333-8333-333333333333';
const SPACE = '44444444-4444-4444-8444-444444444444';

type Placement = 'placed' | 'unplaced' | 'midMove';
type Grant = 'pageEdit' | 'spaceWriter' | 'both' | 'neither';
type World = 'noShare' | 'share';

interface Cell {
  placement: Placement;
  grant: Grant;
  world: World;
}

type Perms = Record<string, boolean>;

/**
 * The PDP's answers for one cell. `pageEdit` = the page is restricted and the caller holds a writer grant on it;
 * `spaceWriter` = edit on the row's space. The caller always views the row's space (a member at least).
 */
function facts({ placement, grant, world }: Cell): { page: Perms; space: Perms; lineageRestricted: boolean } {
  const pageGrant = grant === 'pageEdit' || grant === 'both';
  const writer = grant === 'spaceWriter' || grant === 'both';
  const share = world === 'share';
  const space = { view: true, edit: writer, administer: false, share };
  const page =
    placement === 'placed'
      ? { view: true, edit: pageGrant || writer, locked: pageGrant, share }
      : placement === 'unplaced'
        ? { view: false, edit: false, locked: false, share: false }
        : // Placed in the OLD space, where the caller may edit and share.
          { view: true, edit: true, locked: pageGrant, share: true };
  return { page, space, lineageRestricted: pageGrant };
}

function pdpFor(c: Cell) {
  const f = facts(c);
  const tryCheckBulk = jest.fn(
    async (_s: unknown, items: Array<{ permission: string; resourceType: string; resourceId: string }>) =>
      items.map((i) => {
        const table = i.resourceType === 'space' && i.resourceId === SPACE ? f.space : i.resourceType === 'page' ? f.page : {};
        // Unmodelled → true: a new pass path keyed on it shows up as a gate pass where it must refuse.
        return i.permission in table ? table[i.permission] : true;
      }),
  );
  return { tryCheckBulk, lineageRestricted: f.lineageRestricted };
}

/** The fork DB for the repo's lineage walk: a one-row walk that ends at a root. */
function lineageDb(restricted: boolean) {
  return spyKysely((q) => [{ id: q.parameters[0], parent_page_id: null, depth: 0, restricted }]).db;
}

const page = { id: PAGE, spaceId: SPACE } as any;
const user = { id: USER } as any;

async function engineAllowsEdit(c: Cell): Promise<boolean> {
  const pdp = pdpFor(c);
  const authz = pdp as any;
  const spaceMembers = new PdpSpaceMemberRepo({} as any, {} as any, {} as any, {} as any, authz);
  const pagePermissions = new PdpPagePermissionRepo(lineageDb(pdp.lineageRestricted), {} as any, {} as any, authz);
  const engine = new PageAccessService(pagePermissions, new SpaceAbilityFactory(spaceMembers), {} as any);
  try {
    await engine.validateCanEdit(page, user);
    return true;
  } catch (e) {
    if (e instanceof ForbiddenException || e instanceof NotFoundException) return false;
    throw e;
  }
}

async function gate(c: Cell): Promise<'pass' | '403'> {
  const g = new SharePublishGate('remote', pdpFor(c) as any, { log: jest.fn() } as never);
  try {
    await g.requirePublish(USER, page, 'POST /api/shares/create');
    return 'pass';
  } catch (e) {
    if (e instanceof ForbiddenException) return '403';
    throw e;
  }
}

const cells = (world: World): Cell[] =>
  (['placed', 'unplaced', 'midMove'] as const).flatMap((placement) =>
    (['pageEdit', 'spaceWriter', 'both', 'neither'] as const).map((grant) => ({ placement, grant, world })),
  );

describe('share publish parity: SharePublishGate ⇔ the route’s edit check', () => {
  it.each(cells('noShare'))('no share: $placement / $grant → the gate refuses whenever the engine lets edit', async (c) => {
    if (await engineAllowsEdit(c)) expect(await gate(c)).toBe('403');
  });

  it.each(cells('share'))('share on the page and its space: $placement / $grant → the gate passes whenever the engine lets edit', async (c) => {
    if (await engineAllowsEdit(c)) expect(await gate(c)).toBe('pass');
  });

  it('non-vacuity: the engine lets edit in every placement, including through the space-role fallback', async () => {
    const allowed: string[] = [];
    for (const c of cells('noShare')) if (await engineAllowsEdit(c)) allowed.push(`${c.placement}/${c.grant}`);
    expect(allowed).toEqual([
      'placed/pageEdit',
      'placed/spaceWriter',
      'placed/both',
      'unplaced/spaceWriter',
      'midMove/pageEdit',
      'midMove/spaceWriter',
      'midMove/both',
    ]);
  });
});
