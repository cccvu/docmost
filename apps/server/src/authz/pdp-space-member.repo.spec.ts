import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import * as ts from 'typescript';
import { PdpSpaceMemberRepo } from './pdp-space-member.repo';
import SpaceAbilityFactory from '../core/casl/abilities/space-ability.factory';
import { NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { SpaceCaslAction, SpaceCaslSubject } from '../core/casl/interfaces/space-ability.type';

/**
 * CCC authorization unit test — NOT upstream Docmost code.
 *
 * #542: the native space role is synthesized from the PDP's space administer/edit/view STRICTLY, so the native
 * engine (CASL and the collab connect) never grants more than the PDP does. No view → no role; view without edit →
 * reader; admin needs all three. Every one of the eight combinations is pinned, plus the fail-closed PDP error
 * (#696: a 503, never a role and never the deny-shaped "no role").
 */
const USER = 'u1';
const SPACE = 's1';

function repoAnswering(answer: (checks: Array<{ permission: string }>) => boolean[] | null) {
  const authz = { tryCheckBulk: jest.fn(async (_s: unknown, checks: Array<{ permission: string }>) => answer(checks)) };
  const repo = new PdpSpaceMemberRepo({} as any, {} as any, {} as any, {} as any, authz as any);
  return { repo, authz };
}

const grantsRepo = (g: { administer: boolean; edit: boolean; view: boolean }) =>
  repoAnswering((checks) => checks.map((c) => g[c.permission as keyof typeof g] === true));

describe('PdpSpaceMemberRepo.getUserSpaceRoles — the native role is the PDP bits, strictly (#542)', () => {
  const combos: Array<[boolean, boolean, boolean, 'admin' | 'writer' | 'reader' | undefined]> = [
    // administer, edit, view → role
    [false, false, false, undefined],
    [true, false, false, undefined], // manage_members only: no view, no role (was admin)
    [false, true, false, undefined], // edit only: no view, no role (was writer)
    [true, true, false, undefined], // no view, no role (was admin)
    [false, false, true, 'reader'],
    [true, false, true, 'reader'], // administer + view without edit: reader (was admin) — ADR 0025 amendment
    [false, true, true, 'writer'],
    [true, true, true, 'admin'],
  ];

  it.each(combos)('administer=%s edit=%s view=%s → %s', async (administer, edit, view, expected) => {
    const { repo, authz } = grantsRepo({ administer, edit, view });
    const roles = await repo.getUserSpaceRoles(USER, SPACE);
    if (expected === undefined) {
      // The upstream contract: undefined (not []) when the user has no role in the space.
      expect(roles).toBeUndefined();
    } else {
      expect(roles).toEqual([{ userId: USER, role: expected }]);
    }
    expect(authz.tryCheckBulk).toHaveBeenCalledTimes(1);
    expect(authz.tryCheckBulk).toHaveBeenCalledWith({ provider: 'docmost', externalId: USER }, [
      { permission: 'administer', resourceType: 'space', resourceId: SPACE },
      { permission: 'edit', resourceType: 'space', resourceId: SPACE },
      { permission: 'view', resourceType: 'space', resourceId: SPACE },
    ]);
  });

  it('#696: a PDP that could not answer (tryCheckBulk → null) is a 503 — never a role, never "no role"', async () => {
    // HttpAuthzClient.tryCheckBulk reports a transport error, timeout, non-2xx or malformed answer as null.
    const { repo } = repoAnswering(() => null);
    const err = await repo.getUserSpaceRoles(USER, SPACE).catch((e) => e);
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect(err.getStatus()).toBe(503);
    expect(err.message).toBe('authorization is temporarily unavailable; retry shortly');
  });

  it('a thrown PDP error propagates (never read as a role)', async () => {
    const authz = { tryCheckBulk: jest.fn(async () => Promise.reject(new Error('pdp down'))) };
    const repo = new PdpSpaceMemberRepo({} as any, {} as any, {} as any, {} as any, authz as any);
    await expect(repo.getUserSpaceRoles(USER, SPACE)).rejects.toThrow('pdp down');
  });

  describe('through the REAL SpaceAbilityFactory (what every native CASL path sees)', () => {
    it('a view-less space admin gets no ability at all: 404, so no page read/write, no permanent delete', async () => {
      const { repo } = grantsRepo({ administer: true, edit: false, view: false });
      await expect(new SpaceAbilityFactory(repo).createForUser({ id: USER } as any, SPACE)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('administer + view without edit reads pages but cannot manage them or the settings', async () => {
      const { repo } = grantsRepo({ administer: true, edit: false, view: true });
      const ability = await new SpaceAbilityFactory(repo).createForUser({ id: USER } as any, SPACE);
      expect(ability.can(SpaceCaslAction.Read, SpaceCaslSubject.Page)).toBe(true);
      expect(ability.can(SpaceCaslAction.Manage, SpaceCaslSubject.Page)).toBe(false);
      expect(ability.can(SpaceCaslAction.Manage, SpaceCaslSubject.Settings)).toBe(false);
    });

    it('#696: a PDP that could not answer is a 503 there too — not the 404 "Space permissions not found"', async () => {
      const { repo } = repoAnswering(() => null);
      await expect(new SpaceAbilityFactory(repo).createForUser({ id: USER } as any, SPACE)).rejects.toBeInstanceOf(
        ServiceUnavailableException,
      );
    });

    it('control: administer + edit + view is a full space admin (the test is not vacuous)', async () => {
      const { repo } = grantsRepo({ administer: true, edit: true, view: true });
      const ability = await new SpaceAbilityFactory(repo).createForUser({ id: USER } as any, SPACE);
      expect(ability.can(SpaceCaslAction.Manage, SpaceCaslSubject.Page)).toBe(true);
      expect(ability.can(SpaceCaslAction.Manage, SpaceCaslSubject.Settings)).toBe(true);
    });
  });
});

describe('PdpSpaceMemberRepo native space list (#1307): PDP roles, never the mirror', () => {
  const S = ['s-reader', 's-writer', 's-admin', 's-admin-no-view', 's-edit-no-view', 's-none'];
  const bits: Record<string, Array<'view' | 'edit' | 'administer'>> = {
    's-reader': ['view'],
    's-writer': ['view', 'edit'],
    's-admin': ['view', 'edit', 'administer'],
    's-admin-no-view': ['administer'],
    's-edit-no-view': ['edit'],
    's-none': [],
  };
  const repoWith = (fail?: string) => {
    const authz = {
      tryFilterResources: jest.fn(async (_s: unknown, permission: string, _t: string, ids: string[]) =>
        permission === fail ? null : ids.filter((id) => bits[id]?.includes(permission as any)),
      ),
      tryLookupResources: jest.fn(async () => (fail === 'lookup' ? null : S)),
    };
    return { repo: new PdpSpaceMemberRepo({} as any, {} as any, {} as any, {} as any, authz as any), authz };
  };

  it('getUserRolesForSpaces applies the strict #542 mapping, one row per space with a role', async () => {
    const { repo } = repoWith();
    expect(await repo.getUserRolesForSpaces(USER, S)).toEqual([
      { spaceId: 's-reader', role: 'reader' },
      { spaceId: 's-writer', role: 'writer' },
      { spaceId: 's-admin', role: 'admin' },
    ]);
  });

  it('getUserRolesForSpaces: no ids → no PDP call', async () => {
    const { repo, authz } = repoWith();
    expect(await repo.getUserRolesForSpaces(USER, [])).toEqual([]);
    expect(authz.tryFilterResources).not.toHaveBeenCalled();
  });

  it.each(['view', 'edit', 'administer'])('#716: getUserRolesForSpaces is a 503 when %s cannot be answered', async (p) => {
    const { repo } = repoWith(p);
    await expect(repo.getUserRolesForSpaces(USER, S)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('#716: getUserSpaces is a 503 before any database read when the PDP cannot list spaces', async () => {
    // The db stub is `{}`: reaching it would throw a TypeError, not the 503.
    const { repo } = repoWith('lookup');
    await expect(repo.getUserSpaces(USER, { limit: 20 } as any)).rejects.toBeInstanceOf(ServiceUnavailableException);
  });
});

/**
 * SOURCE TRIPWIRE — the `getUserSpaces` override copies upstream's query body (search filter, member count, cursor
 * paging), so an upstream change to it would not reach the replacement. A changed token in the upstream method turns
 * this red: RE-READ it, re-sync the override, then pin the digest printed in the failure. Comments and formatting do
 * not count. Pinned at upstream v0.95.0.
 */
describe('tripwire — upstream SpaceMemberRepo.getUserSpaces, which the PDP override replicates', () => {
  const UPSTREAM = 'database/repos/space/space-member.repo.ts';
  const PINNED_DIGEST = '10c40459ca5a229e';

  const tokenStream = (src: string): string => {
    const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, src);
    const out: string[] = [];
    for (let k = scanner.scan(); k !== ts.SyntaxKind.EndOfFileToken; k = scanner.scan()) out.push(scanner.getTokenText());
    return out.filter((t, i) => !(t === ',' && [')', ']', '}'].includes(out[i + 1]))).join(' ');
  };
  const digest = (src: string) => createHash('sha256').update(tokenStream(src)).digest('hex').slice(0, 16);

  const upstreamMethod = (): string => {
    const file = ts.createSourceFile(
      UPSTREAM,
      readFileSync(join(__dirname, '..', UPSTREAM), 'utf8'),
      ts.ScriptTarget.Latest,
      true,
    );
    for (const node of file.statements) {
      if (ts.isClassDeclaration(node) && node.name?.text === 'SpaceMemberRepo') {
        const found = node.members.find((m) => ts.isMethodDeclaration(m) && m.name.getText(file) === 'getUserSpaces');
        if (found) return found.getText(file);
      }
    }
    throw new Error('SpaceMemberRepo.getUserSpaces not found: upstream renamed it, re-sync the PDP override');
  };

  it('is unchanged since the override was last synced', () => {
    const now = digest(upstreamMethod());
    if (now !== PINNED_DIGEST) {
      throw new Error(
        `SpaceMemberRepo.getUserSpaces changed upstream (digest ${now}, pinned ${PINNED_DIGEST}). Re-read it, re-sync ` +
          `authz/pdp-space-member.repo.ts getUserSpaces (selection, search filter, cursor fields), then pin '${now}'.`,
      );
    }
  });
});
