import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { QueueName } from '../../integrations/queue/constants';
import { INERT_QUEUE_NAMES } from './inert-queue';

/**
 * wiki-v2 #650: a BullMQ queue with a producer and no consumer keeps every job in Redis (`noeviction`) forever, as
 * `{ai-queue}` and `{search-queue}` did. So every queue some code injects (`@InjectQueue(QueueName.X)`) has a
 * `@Processor(QueueName.X)` in this tree, or is in one of the two reasoned sets below. An upstream merge that adds a
 * producer for a queue nobody consumes here goes red.
 *
 * - INERT: bound to an `InertQueue` by `queue.module.ts` (`authz/queue/inert-queue.ts`); must equal `INERT_QUEUE_NAMES`
 *   exactly, and `queue.module.ts` must register no BullMQ queue for them.
 * - GATED: a real queue whose consumer is Enterprise/cloud code, produced to only behind the reason's gate; every file
 *   that injects it must contain that gate.
 */
const SRC_ROOT = resolve(__dirname, '..', '..');

const GATED: Partial<Record<QueueName, { gate: string; reason: string }>> = {
  [QueueName.BILLING_QUEUE]: {
    gate: 'isCloud()',
    reason: 'Stripe seat sync and trial jobs for Docmost cloud; every add is behind environmentService.isCloud()',
  },
};

const sourceFiles = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return e.name === 'node_modules' ? [] : sourceFiles(p);
    return /\.ts$/.test(e.name) && !/\.(spec|testkit|d)\.ts$/.test(e.name) ? [p] : [];
  });

const queueRefs = (text: string, decorator: 'InjectQueue' | 'Processor'): string[] =>
  [...text.matchAll(new RegExp(`@${decorator}\\(\\s*QueueName\\.(\\w+)`, 'g'))].map((m) => m[1]);

describe('every injected BullMQ queue has a consumer, or is inert or gated for a reason (wiki-v2 #650)', () => {
  const files = sourceFiles(SRC_ROOT).map((f) => ({ file: relative(SRC_ROOT, f).split(sep).join('/'), text: readFileSync(f, 'utf8') }));
  const injectedBy = new Map<string, string[]>();
  const processed = new Set<string>();
  for (const { file, text } of files) {
    for (const key of queueRefs(text, 'InjectQueue')) injectedBy.set(key, [...(injectedBy.get(key) ?? []), file]);
    for (const key of queueRefs(text, 'Processor')) processed.add(key);
  }
  const keyOf = (name: QueueName) => Object.entries(QueueName).find(([, v]) => v === name)![0];
  const inertKeys = new Set(INERT_QUEUE_NAMES.map(keyOf));
  const gatedKeys = new Set(Object.keys(GATED).map((n) => keyOf(n as QueueName)));

  it('scanned the tree (anti-vacuity: known producers and consumers are found)', () => {
    expect(files.length).toBeGreaterThan(300);
    expect(injectedBy.get('NOTIFICATION_QUEUE')?.length).toBeGreaterThan(1);
    expect(processed.has('GENERAL_QUEUE')).toBe(true);
    expect(processed.has('HISTORY_QUEUE')).toBe(true);
  });

  it('every injected queue has a @Processor, or is in the inert or gated set', () => {
    const unconsumed = [...injectedBy.keys()].filter((k) => !processed.has(k) && !inertKeys.has(k) && !gatedKeys.has(k));
    // A queue listed here is produced to and never consumed: its jobs stay in Redis forever. Add a @Processor, or bind
    // it in authz/queue/inert-queue.ts (INERT_QUEUE_NAMES) with its reason, or add it to GATED with the gate it is
    // produced behind.
    expect(unconsumed.map((k) => `${k} <- ${injectedBy.get(k)!.join(', ')}`)).toEqual([]);
  });

  it('the inert and gated sets are exactly the injected queues with no @Processor (no stale or redundant entry)', () => {
    const noConsumer = [...injectedBy.keys()].filter((k) => !processed.has(k)).sort();
    expect([...inertKeys, ...gatedKeys].sort()).toEqual(noConsumer);
    expect([...inertKeys].filter((k) => gatedKeys.has(k))).toEqual([]);
  });

  it(`the inert set is exactly what queue.module.ts rebinds: ${[...inertKeys].join(', ')}`, () => {
    const mod = files.find((f) => f.file === 'integrations/queue/queue.module.ts')!.text;
    const registered = [...mod.matchAll(/registerQueue\(\s*\{\s*name:\s*QueueName\.(\w+)/g)].map((m) => m[1]);
    expect(registered.length).toBeGreaterThan(5); // anti-vacuity: the regex reads the real registrations
    // A BullMQ queue for an inert name would be a real Redis queue again (or fight the inert provider for its token).
    expect(registered.filter((k) => inertKeys.has(k))).toEqual([]);
    expect(mod).toMatch(/providers:\s*\[[^\]]*\.\.\.inertQueueProviders/);
    expect(mod).toMatch(/exports:\s*\[[^\]]*\.\.\.inertQueueProviders/);
    // Every injected queue that is not inert has a BullMQ registration, so it resolves to a real queue.
    const unregistered = [...injectedBy.keys()].filter((k) => !inertKeys.has(k) && !registered.includes(k));
    expect(unregistered).toEqual([]);
  });

  it('every file that injects a gated queue carries its gate', () => {
    const ungated = Object.entries(GATED).flatMap(([name, { gate }]) =>
      (injectedBy.get(keyOf(name as QueueName)) ?? [])
        .filter((file) => !files.find((f) => f.file === file)!.text.includes(gate))
        .map((file) => `${file} injects ${name} without ${gate}`),
    );
    expect(ungated).toEqual([]);
  });
});
