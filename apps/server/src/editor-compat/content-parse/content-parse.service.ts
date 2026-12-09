/**
 * #626 — convert untrusted HTML/Markdown to ProseMirror JSON OFF the event loop, inside fixed bounds.
 *
 * Fork-owned. Every write that carries HTML or Markdown (`/api/pages/*` content writes, the `/v1` and MCP page tools
 * relayed to them, validate-content, and both importers) converts it here. The conversion itself is unchanged
 * (`content-parse.worker.ts` runs `markdownToHtml` → `htmlToJson`), but it runs in ONE warm converter CHILD PROCESS
 * (wiki-v2 issue 1032; a worker thread before), because on the main thread its cost is unbounded: happy-dom spends
 * ~0.1–0.3 ms and ~5–8 KB of heap per element, so 1 MiB of plain block markup kept the event loop busy for 8–130 s, or
 * reached its heap limit (see ADR 0031).
 *
 * Bounds (CONTENT_PARSE_LIMITS), all fail-closed; nothing ever falls back to a parse on the main thread:
 *   - admission: one conversion at a time (`slot`), and at most ONE per principal queued or running (`principals`),
 *     so a principal's concurrent writes wait for each other and can never fill the queue ahead of everyone else.
 *     No slot within `waitMs` → 503 `engine_busy` (retryable; the content was not applied). A principal is a HUMAN
 *     (`user:<id>`) wherever one is known: their requests, the zip imports they start (`batchConversion`, which may
 *     wait `batchWaitMs`) and the platform's validate-content on their behalf all share that one key (#642).
 *   - fairness (#642): `waitMs` > `deadlineMs`, and a principal whose conversion killed the converter keeps its own
 *     turn until the replacement is ready, so one principal can delay another by at most one conversion, never past
 *     its wait.
 *   - the process is the boundary (wiki-v2 issue 1032): the child runs under a kernel data cap (`dataCapMb`, RLIMIT_DATA via
 *     `ulimit -d`: the V8 heap AND native memory, refused at allocation time) with its own `memoryMb` old space below
 *     it, and `oom_score_adj` 1000. `deadlineMs` from dispatch is enforced with SIGKILL (it stops a synchronous parse;
 *     a Promise race cannot). A memory death or a deadline kill → 422 `content_too_complex` (not retryable
 *     unchanged), as are `maxNodes` nodes / `maxChars` characters in the result; any other abnormal exit, or a child that
 *     cannot start → 503 `engine_busy`, logged as an error. Every abnormal exit is logged `CONVERTER_CHILD_EXIT`.
 *   - hot spare (wiki-v2 issue 1032): `spareChildren` idle, loaded children wait beside the active one. When the active one
 *     dies or is killed, a ready spare takes over at once (no reload gap for the next request) and a new spare loads in
 *     the background. Only one child ever converts. Without a ready spare, the #716 reload rules below apply.
 *   - exit attribution (wiki-v2 issue 1032), IMPORT class only: an abnormal exit the input caused (a memory death, a
 *     deadline kill, any other exit of the child) while an import-class op was in flight is a strike on its principal.
 *     The `exitStrikes`-th strike within `exitCooldownMs` puts that principal's IMPORT work in a cooldown: refused 429
 *     `conversion_budget_exhausted` + Retry-After for `exitCooldownMs`. The strikes before that answer exactly what a
 *     conversion answered before wiki-v2 issue 1032 (422 / 503). A batch (zip import) whose op caused one is refused at once on its
 *     next conversion, so the import stops at that page. Edits are never struck or cooled down: an edit-class exit is
 *     bounded by the budget (its time and the reload are charged), and editing is never refused for a past exit. Two
 *     endings are not the input's doing and are never attributed (503, no strike, no breaker): a SIGKILL the engine did
 *     not send with no memory-limit signature (`killed`: the kernel under the task's memory pressure, an operator), and
 *     a request that never reached the child (`unsent`: the IPC send failed).
 *   - the import class (wiki-v2 issue 1032): a request is `edit` (default) or `import` (the zip import's `batchConversion`
 *     queue, and the import pre-pass ops). Once import-class exits within `importBreakerWindowMs` come from
 *     `importBreakerPrincipals` DISTINCT principals, the import breaker trips (one principal ending the child again and
 *     again meets its own strikes, never this breaker). wiki-v2 issue 1094: a tripped breaker FENCES the offenders, it
 *     refuses nobody else: every principal with an exit in the window (bar `background`) gets the exit cooldown at once,
 *     and while it stays tripped any principal's next import-class exit fences that principal on the spot (a strike
 *     limit of one). Before, it refused every principal's imports 503 until the window cleared, so three accounts that
 *     each ended the child once per window held imports down for everyone. The fence is a cooldown, so it outlives the
 *     breaker. While the active child's boot canary says its data cap is missing (Linux), import-class requests are
 *     refused 503 (CONVERTER_RLIMIT_MISSING). Edit-class requests are never gated by either. Import-class work is never
 *     small.
 *   - the import lane (wiki-v2 issue 1094): every import-class conversion reaches the converter through a lane of ONE
 *     (the #716 serialize lane's pattern), so a write waits behind at most one import op however many imports run.
 *   - budget (#642): each human's key has a token bucket of CONVERTER time (`budgetCapacityMs`, refilled at
 *     `budgetRefillMsPerMinute`), charged on settle with the conversion's wall time — a killed one up to its kill — plus
 *     the reload it caused. A key whose bucket is empty (≤ 0) is refused at admission, before it queues: 429
 *     `conversion_budget_exhausted` with the seconds until it is positive again. A batch caller (`batchConversion`)
 *     is admitted ONCE, on its first conversion, where it waits for the refill within its batch wait instead; its
 *     later conversions are charged but never gated: a budget wait per page would stretch a large import past its
 *     30-minute deadline (wiki-v2 issue 1035), and since wiki-v2 #1051 the zip import converts with no transaction
 *     open, so the budget's other bounds (the overdraft refusal, one turn at a time) are what limit it.
 *     Actorless keys (`background`, `batch:<id>`) are exempt. The bucket itself is `ConversionBudget`
 *     (conversion-budget.ts, #716 M7); an admitted batch is refused 429 once it overdraws past `batchOverdraftMs`
 *     (#716 I3). A human with no Docmost user converts under `identity:<platform id>` (#716 I6), never `background`.
 *   - small interactive inputs (#716): a non-batch edit-class conversion of at most `smallInputBytes` takes the
 *     converter ahead of larger waiters (an urgent turn, aged after `smallAgingMs` so a large waiter is never starved,
 *     but never ahead of a small one that has already waited out a large conversion, #731). That priority is
 *     all it gets: the same `deadlineMs` and `waitMs` as every other conversion (#716 load run: a 3 s deadline of its
 *     own killed a 17 KB page that took 3.3 s on a contended CPU, a non-retryable 422 for an ordinary edit). A killed
 *     conversion with no ready spare holds the converter until its replacement is ready, and the
 *     waiters' clocks stop for that reload (credited up to `reloadCreditMs` each), so it is bounded and counted once.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  BadRequestException,
  InternalServerErrorException,
  Logger,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ClsServiceManager } from 'nestjs-cls';
import { OpSemaphore, OpSemaphoreTimeout } from '../../authz/page-write/op-semaphore';
import { AUDIT_CONTEXT_KEY, type AuditContext } from '../../common/middlewares/audit-context.middleware';
import type { DistributiveOmit, ParseFormat, ParseReply, ParseRequest } from './content-parse.worker';
import {
  type BatchBudgetTurn,
  ConversionBudget,
  ConversionBudgetExhaustedException,
  type ConversionBudgetLimits,
  isBudgetExempt,
} from './conversion-budget';
import { type ChildOpName, IMPORT_OP_NAMES } from './converter-protocol';
import { type ChildInflight, ConverterChild, launchConverter } from './converter-process';
import { type ImportBoundDetail, importBoundMessage } from '../import/import-bounds';
import type { ImportPageOptions } from '../import/import-page';

export type { ParseFormat } from './content-parse.worker';
export type { ChildOpName } from './converter-protocol';
// #716 M7: the budget moved to conversion-budget.ts; re-exported so every existing import keeps working.
export { ConversionBudget, ConversionBudgetExhaustedException, isBudgetExempt };
export type { BatchBudgetTurn, ConversionBudgetLimits };

/** #734: milliseconds since `from` on the monotonic clock (`performance.now()`), which a wall-clock step cannot move. */
function elapsedSince(from: number): number {
  return performance.now() - from;
}

/**
 * wiki-v2 issue 1032: what a conversion is for. `import` work (the zip import's batch queue, the import pre-pass ops) is
 * struck and cooled down per principal (fenced by the import breaker too, wiki-v2 issue 1094), refused as a class while
 * the child's data cap is missing, goes through the import lane, and is never a small/urgent turn; `edit` work never is.
 */
export type ConversionClass = 'edit' | 'import';

export interface ContentParseLimits extends ConversionBudgetLimits {
  /** Wall-clock limit for one conversion, from the moment it is handed to a ready converter. */
  deadlineMs: number;
  /** How long a request may wait for its turn (its own earlier conversion, then the converter), in total. */
  waitMs: number;
  /** The converter child's old-generation heap cap (its own `--max-old-space-size`), in MiB. */
  memoryMb: number;
  /**
   * wiki-v2 issue 1032: the converter child's kernel data cap (RLIMIT_DATA, `ulimit -d`), in MiB: heap + native memory,
   * refused at allocation time. Above `memoryMb`, so an ordinary heap-limit exit ends the child cleanly first.
   */
  dataCapMb: number;
  /** wiki-v2 issue 1032: idle, loaded hot spares kept beside the active child (0: none, the #716 reload path). */
  spareChildren: number;
  /** The most nodes a converted document may have. */
  maxNodes: number;
  /** The most characters a result may carry: every string in the JSON, or the HTML of a Markdown → HTML conversion. */
  maxChars: number;
  /** How long work with no request actor (a queue job, not a caller waiting on a response) may wait for its turn. */
  batchWaitMs: number;
  /** How long a fresh converter may take to load the parsers. */
  startupMs: number;
  /** #716: a non-batch input of at most this many UTF-8 bytes is a small interactive conversion. */
  smallInputBytes: number;
  /**
   * #716: the queue-aging bound, NOT a deadline: a large waiter that has waited this long is served before any small
   * one. A small conversion keeps the normal `deadlineMs` and `waitMs`; only its place in the queue differs.
   */
  smallAgingMs: number;
  /**
   * #716: the most wait a converter reload (after a kill, with no ready spare) gives back to one waiter: the reload
   * holds the converter without converting anything, so a waiter's clock stops for it, up to this much in total.
   */
  reloadCreditMs: number;
  /**
   * wiki-v2 issue 1032: the strike window, and how long a principal whose import-class ops ended the child `exitStrikes`
   * times within it then has its import work refused (429). 0: never.
   */
  exitCooldownMs: number;
  /** wiki-v2 issue 1032: import-class abnormal exits per principal within `exitCooldownMs` that start its cooldown (the K-th does). */
  exitStrikes: number;
  /**
   * wiki-v2 issue 1032: distinct principals with an import-class abnormal exit within the window that trip the import
   * breaker (the N-th does). wiki-v2 issue 1094: tripped, it fences those principals (the exit cooldown), never anyone else.
   */
  importBreakerPrincipals: number;
  /** wiki-v2 issue 1032: the import breaker's sliding window. */
  importBreakerWindowMs: number;
}

/**
 * Measured on a dev laptop; production (Graviton ARM64) is estimated ~2–2.5× slower single-threaded (ADR 0031):
 *   - deadline 7 s: ~1 MiB of real Markdown (1.28 Mi characters of HTML, 42k nodes) converts in ~0.56 s here with
 *     happy-dom 21 (it was ~2.0 s on 20.8.9, which re-parsed every CSS selector on every match), so ≤~1.4 s in
 *     production at idle. Past it is 422 `content_too_complex`.
 *   - wait 8 s, longer than the deadline plus lag (#642): a principal is admitted behind at most one conversion of each
 *     principal ahead of it, a killed conversion's principal waits out the converter's reload (`convert`), and (#716)
 *     the converter is not handed on until that reload is done — but the reload is nobody's conversion, so it stops the
 *     waiters' clocks (`reloadCreditMs`, 3.5 s at most per waiter): one principal looping deadline-length conversions
 *     can never make another wait past 7 s + its lag of its own wait time. Worst case, with a reload: 8 + 3.5 + 7 =
 *     18.5 s; without one: 8 + 7 = 15 s (#716 review: folding the reload into an 11.5 s wait had raised the no-reload
 *     worst case to 18.5 s too). wiki-v2 issue 1032: with a ready hot spare a kill costs no reload at all. That is only the
 *     CONVERSION's share of the platform's 20 s content-write relay timeout: the same relay call also reads the page,
 *     runs the edit check and applies + stores the result (the settle and pageInfo are separate calls, before it).
 *     Under load those took the rest and more (#716: 1 write in 12 crossed 20 s), so the margin comes from cutting
 *     their main-thread work, not from this budget.
 *   - small inputs (#716), ≤ 32 KiB, non-batch: served ahead of larger waiters, and otherwise like any conversion:
 *     deadline 7 s, wait 8 s (a 32 KiB page converts in ~0.25 s here, ≤~1.2 s at Graviton × CFS contention; the #716
 *     load run saw a 17 KB page take 3.3 s on a contended CPU, which a 3 s small deadline answered 422). Worst case,
 *     the same as a large write's: wait 8 + reload ≤ 3.5 + deadline 7 = 18.5 s < the 20 s relay. A small write waits
 *     out at most ONE large conversion (≤ 7 s + lag ≤ 8 s, its reload credited), plus the small conversions of the
 *     small principals queued ahead of it; past the wait is 503 as before. Aging 3 s (`smallAgingMs`, a queue bound,
 *     not a deadline): a large waiter that has waited that long goes before a small one, so it waits at most 3 + one
 *     small conversion + lag (≤ 1 s) past the running one: within its own 8 s for every small conversion up to 4 s
 *     (~3× the contended measurement), reloads credited. A pathological small input that runs longer can push that
 *     one large waiter to a retryable 503; the budget bounds how often one principal can do that.
 *     #731: except a small write that has already waited out a large conversion, which goes first. Before, aging
 *     granted the next aged large conversion ahead of it too, so whenever large conversions ran past 3 s (always, at
 *     the A1 load) a small write waited the running one AND an aged one, past its 8 s (2.7% of A1's small writes were
 *     503). Now a large waiter behind a large conversion also waits out the small writes queued behind that one (at
 *     most one per small principal, each a small conversion), then goes; the small stream's rate never delays it
 *     more, so it still never starves (op-semaphore.ts `agingMs`).
 *   - heap 1 GiB, data cap 1.5 GiB (wiki-v2 issue 1032 Step-0 spike, the arm64 docmost image): that page needs ~384 MB;
 *     dense 1 MiB markup (99k nodes) 768 MB; the honest worst case (4 MiB import page, export) peaked at ≤ 1,048 MB of
 *     data. Oversized inputs still die on V8's 1024 MiB heap limit first; the 1536 MiB data cap bounds what the heap
 *     cap does not see (ArrayBuffers, malloc, thread stacks). RLIMIT_AS is unusable (Wasm reserves ~10 GB). The child
 *     idles at ~165 MB, so one hot spare costs that much. check-infra-config §27 reads memoryMb, dataCapMb and
 *     spareChildren from here: keep each a plain integer literal on its own line.
 *   - nodes 100k: dense 1 MiB markup is 99k nodes, the real 1.25 MiB page 61k. It bounds what the main thread does
 *     with the result (clone, validation, Yjs: ~3 µs a node), independently of how fast the parser is.
 *   - characters 8 Mi: what the node cap cannot bound, one long string repeated in many nodes (a Markdown reference
 *     definition, an `<a href>` around many blocks), which ~200 KiB of input expanded to a 286 MiB result and 1–5 GB
 *     on the main thread. Real content carries ~1.3–1.7 characters of strings per input character (the repo's own
 *     docs: 1.31 MiB of Markdown → 1.68 Mi), so a 1 MiB body stays ≤~2 Mi; input that would reach 8 Mi does not
 *     convert within the deadline anyway.
 *   - batch wait 60 s: a zip import converts every page with no retry (before its insert transaction, wiki-v2 #1051),
 *     so one busy answer fails the whole import. Nobody waits on a response for it, and the converter is ~one job per
 *     principal away. The wait also ends at the import's deadline (wiki-v2 issue 1035, the queue's `signal`).
 *   - budget 30 s, refilled 15 s a minute (#642): the fairness rerun after the echo fix had one abuser looping
 *     deadline-length conversions on the single converter (7 s + kill + reload > the 8 s wait), and 35% of a second
 *     person's small writes were refused busy. 15 s a minute is a quarter of the converter per human, sustained; the
 *     30 s burst is four deadline-length conversions with their reloads. A legitimate heavy writer — a ~1 MiB page
 *     every 20 s at ~1.4–4 s a conversion — uses 4–12 s a minute and is never refused. A caller that has spent its budget gets ~one
 *     deadline-length conversion every 40 s, so the converter is free for everyone else most of the time.
 *   - batch overdraft 480 s (#716 I3, `CONTENT_PARSE_BATCH_OVERDRAFT_MS`, clamped 30 s–10 min): an admitted zip import
 *     is refused 429 (and rolls back) once it has been charged this much past the -capacity floor, so one import gets
 *     at most ~2 × 30 s + 480 s + the refill of converter time (~9 min of conversions), not unbounded. wiki-v2 issue 1032
 *     raised it from 120 s: the import pre-pass now runs in the converter too (charged), so an honest zip page costs
 *     ~2.4× the converter time (a large synthetic Notion-style export: 24.4 ms a page against 10.0 before), and the
 *     pages one import could convert before the refusal fell from ~30.6k to ~9.7k at 120 s; 480 s gives ~29.1k back
 *     (the same records replayed). One import still holds the converter for at most ~10 min, one turn at a time.
 *   - exit strikes 3 in 10 min, then a 10 min cooldown, import class only (wiki-v2 issue 1032, `CONTENT_PARSE_EXIT_STRIKES`
 *     clamped 1–20, `CONTENT_PARSE_EXIT_COOLDOWN_MS` clamped 1 min–1 h, the window and the cooldown alike): an honest
 *     input that is simply too big ends the same way any over-limit input does (the heap cap, the deadline), and must
 *     keep getting the plain 422 it always got, so a first offence or two is no penalty. With a ready hot spare one
 *     kill costs everyone else nothing (no reload), so a few are cheap; what has to be bounded is REPEATED killing by
 *     imports, which the strikes catch: one account's imports can end the converter at most `exitStrikes` times per
 *     window, then are refused for the cooldown. Its edits are never refused for it (an editor is never locked out by
 *     an exit; the budget bounds edit-class exits). The shared `background` key is never struck. The batch stop
 *     (above) does not wait for strikes.
 *   - import breaker at 3 distinct principals per 10 min (wiki-v2 issue 1032, `CONTENT_PARSE_IMPORT_BREAKER_PRINCIPALS`
 *     clamped 1–50, `CONTENT_PARSE_IMPORT_BREAKER_WINDOW_MS` clamped 1 min–1 h): against several accounts; once
 *     import-class abnormal exits within the window come from a third principal, the breaker trips. Distinct principals,
 *     not exits: one account repeating meets its own strikes and cooldown. wiki-v2 issue 1094: tripped, it puts the
 *     principals in the window (and each later one that ends the child while it stays tripped) in the exit cooldown
 *     (429 for their imports, `exitCooldownMs`); everyone else keeps importing. So M accounts cost at most one kill
 *     each per cooldown while it is tripped, and the import lane keeps every write's wait to one import op. Editing is
 *     never gated by it.
 */
/** A whole-number env knob, clamped to [min, max]; unset or junk is `fallback`. */
export function clampedIntFromEnv(raw: string | undefined, fallback: number, min: number, max: number): number {
  const n = raw === undefined || raw.trim() === '' ? NaN : Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
}

/** #716 I3: `CONTENT_PARSE_BATCH_OVERDRAFT_MS`, whole ms, clamped to [30 s, 10 min]; unset or junk is 480 s (wiki-v2 issue 1032). */
export function batchOverdraftFromEnv(raw: string | undefined): number {
  return clampedIntFromEnv(raw, 480_000, 30_000, 600_000);
}

/** wiki-v2 issue 1032: `CONTENT_PARSE_EXIT_COOLDOWN_MS`, whole ms, clamped to [1 min, 1 h]; unset or junk is 10 min. */
export function exitCooldownFromEnv(raw: string | undefined): number {
  return clampedIntFromEnv(raw, 600_000, 60_000, 3_600_000);
}

/** wiki-v2 issue 1032: `CONTENT_PARSE_EXIT_STRIKES`, clamped to [1, 20]; unset or junk is 3. */
export function exitStrikesFromEnv(raw: string | undefined): number {
  return clampedIntFromEnv(raw, 3, 1, 20);
}

/** wiki-v2 issue 1032: `CONTENT_PARSE_IMPORT_BREAKER_PRINCIPALS`, clamped to [1, 50]; unset or junk is 3. */
export function importBreakerPrincipalsFromEnv(raw: string | undefined): number {
  return clampedIntFromEnv(raw, 3, 1, 50);
}

/** wiki-v2 issue 1032: `CONTENT_PARSE_IMPORT_BREAKER_WINDOW_MS`, whole ms, clamped to [1 min, 1 h]; unset or junk is 10 min. */
export function importBreakerWindowFromEnv(raw: string | undefined): number {
  return clampedIntFromEnv(raw, 600_000, 60_000, 3_600_000);
}

export const CONTENT_PARSE_LIMITS: Readonly<ContentParseLimits> = Object.freeze({
  deadlineMs: 7_000,
  waitMs: 8_000,
  memoryMb: 1024,
  dataCapMb: 1536,
  spareChildren: 1,
  maxNodes: 100_000,
  maxChars: 8 * 1024 * 1024,
  batchWaitMs: 60_000,
  startupMs: 30_000,
  budgetCapacityMs: 30_000,
  budgetRefillMsPerMinute: 15_000,
  batchOverdraftMs: batchOverdraftFromEnv(process.env.CONTENT_PARSE_BATCH_OVERDRAFT_MS),
  smallInputBytes: 32 * 1024,
  smallAgingMs: 3_000,
  reloadCreditMs: 3_500,
  exitCooldownMs: exitCooldownFromEnv(process.env.CONTENT_PARSE_EXIT_COOLDOWN_MS),
  exitStrikes: exitStrikesFromEnv(process.env.CONTENT_PARSE_EXIT_STRIKES),
  importBreakerPrincipals: importBreakerPrincipalsFromEnv(process.env.CONTENT_PARSE_IMPORT_BREAKER_PRINCIPALS),
  importBreakerWindowMs: importBreakerWindowFromEnv(process.env.CONTENT_PARSE_IMPORT_BREAKER_WINDOW_MS),
});

/**
 * 422: the content is beyond what one write may convert. Not retryable unchanged: split it. The node and character
 * bounds always refuse the same content; content near the time bound may convert on a later, idle attempt, but a caller
 * should never loop on it.
 * wiki-v2 issue 1032: `message` replaces the generic text for a bound whose answer names its limit (the import pre-pass's
 * per-page attachment cap, `importBoundMessage`); the code is the same.
 */
export class ContentTooComplexException extends UnprocessableEntityException {
  constructor(message?: string) {
    super({
      message:
        message ??
        'The content is too large or complex to convert in one write, so it was not applied. ' +
          'Split it into smaller pages, or add it in parts with append.',
      code: 'content_too_complex',
    });
  }
}

/** 503: no conversion could run in time (or the converter is down). The content was not applied; retry shortly. */
export class ContentParseBusyException extends ServiceUnavailableException {
  constructor(message = 'the wiki engine is busy converting content; the content was not applied — retry shortly') {
    super({ message, code: 'engine_busy' });
  }
}

/**
 * wiki-v2 issue 1032: 503 for import-class work only — the converter's data cap is missing. Edits are still served.
 * `retryAfterSeconds` is when it may pass again: the engine's RetryAfterFilter sends it as the Retry-After. wiki-v2
 * issue 1094: the import breaker no longer refuses with it (it fences the offenders with the 429 exit cooldown), so the
 * data cap is its one cause.
 */
export class ConverterImportsUnavailableException extends ContentParseBusyException {
  constructor(
    readonly retryAfterSeconds: number,
    readonly why: 'rlimit',
  ) {
    super('imports are temporarily unavailable on this server; nothing was imported — retry later'); // wiki-v2 issue 1055: plain words
  }
}

/** A conversion refused on its bounds (422), its capacity (503) or its budget (429) — passed on as is, never relabeled. */
export function isContentParseRefusal(
  err: unknown,
): err is ContentTooComplexException | ContentParseBusyException | ConversionBudgetExhaustedException {
  return (
    err instanceof ContentTooComplexException ||
    err instanceof ContentParseBusyException ||
    err instanceof ConversionBudgetExhaustedException
  );
}

/** What a converter child is launched with (`env`: added to the child's allowlisted environment, for specs). */
export interface ConverterSpawnOptions {
  memoryMb: number;
  dataCapMb: number;
  env?: NodeJS.ProcessEnv;
}

/** Starts one converter child process (IPC channel, piped stderr). Injectable for the specs. */
export type SpawnConverter = (opts: ConverterSpawnOptions) => ChildProcess;

const COMPILED_CHILD = path.join(__dirname, 'content-parse.child.js');
const SOURCE_CHILD = path.join(__dirname, 'content-parse.child.ts');

/**
 * The real converter child: the compiled entry beside this file, or — running from TypeScript sources (jest) — the
 * `.ts` entry through ts-node, as `pnpm test:debug` runs the server. Either way under the data cap (converter-process.ts).
 */
export const spawnContentParseChild: SpawnConverter = ({ memoryMb, dataCapMb, env }) => {
  if (fs.existsSync(COMPILED_CHILD)) return launchConverter({ entry: COMPILED_CHILD, memoryMb, dataCapMb, env });
  // No compiled entry: this is `src`, not `dist`. Compile it on the fly (dev dependencies, never in the image).
  const project = path.resolve(__dirname, '../../../tsconfig.json');
  return launchConverter({
    entry: SOURCE_CHILD,
    memoryMb,
    dataCapMb,
    nodeArgs: ['-r', require.resolve('ts-node/register/transpile-only'), '-r', require.resolve('tsconfig-paths/register')],
    env: { TS_NODE_PROJECT: project, ...env },
  });
};

/** What happened to one conversion: the child's reply, or what the engine saw instead. */
type Outcome =
  | ParseReply
  /**
   * `heap`: a memory death; `exited`: any other exit; `killed`: a SIGKILL from outside the engine with no memory-limit
   * signature (wiki-v2 issue 1032); `unsent`: the request never reached the child (its IPC send failed); `unavailable`: no
   * child could start; `fenced`: import-class work while the data cap is missing.
   */
  | { ok: false; reason: 'heap' | 'exited' | 'killed' | 'unsent' | 'unavailable' | 'fenced' }
  /** #716: `lateMs` is how far past the deadline the kill fired: the main thread's lag at that moment. */
  | { ok: false; reason: 'deadline'; lateMs: number };

/**
 * wiki-v2 issue 1032: an outcome where the child ended on the input it was given (a memory death, the deadline, any other
 * exit): attributed to the principal whose op was in flight. Never `killed` (a signal from outside the engine) or
 * `unsent` (the op never reached the child): those are not the input's doing.
 */
function isAttributableExit(outcome: Outcome): boolean {
  if (outcome.ok) return false;
  const reason = (outcome as { reason: string }).reason;
  return reason === 'heap' || reason === 'exited' || reason === 'deadline';
}

/** One conversion's outcome, its own time, and — when it cost the converter and no spare was ready — the reload. */
interface Run {
  outcome: Outcome;
  ms: number;
  /** Set when this conversion killed or lost the child and no ready spare took over: settles once the replacement is ready (or failed to start). */
  reload: Promise<unknown> | null;
}

/** wiki-v2 issue 1032: after a spare fails to start, how long before another is tried (a broken launch must not spin). */
const SPARE_RETRY_MS = 5_000;

/**
 * wiki-v2 issue 1094: after the ACTIVE child fails to start, no new one is launched for this long, doubling per failure
 * in a row up to the cap; until then every conversion is answered 503 at once instead of each waiting up to
 * `startupMs` on its own launch. The first conversion after it is the probe; a load resets it.
 */
const START_BACKOFF_MS = 5_000;
const START_BACKOFF_MAX_MS = 60_000;

/** wiki-v2 issue 1094: the most principals the import breaker remembers (the oldest in-window exits go first). */
const IMPORT_EXITS_MAX = 1_024;

/** Whole seconds for a Retry-After, at least 1. */
const retryAfterSec = (ms: number): number => Math.max(1, Math.ceil(ms / 1000));

const IMPORT_OPS: ReadonlySet<string> = new Set(IMPORT_OP_NAMES);

export interface ContentParsePoolOptions {
  /** The platform the canary rule follows (Linux: a child must prove its data cap). Default: this process's. */
  platform?: NodeJS.Platform;
  /** wiki-v2 issue 1094: the start backoff's first delay and cap, in ms (specs). Default: 5 s doubling to 60 s. */
  startBackoff?: { baseMs: number; maxMs: number };
  /** wiki-v2 issue 1094: the most principals the import breaker remembers (specs; never below `importBreakerPrincipals`). */
  importExitsMax?: number;
}

export class ContentParsePool {
  private readonly logger = new Logger('ContentParse');
  /** The one converter: one conversion at a time. Small interactive conversions take an urgent turn (#716). */
  private readonly slot: OpSemaphore;
  /**
   * #716: export serializations wait for the converter through this lane of ONE, so at most one of them is ever queued
   * on (or holding) it: a write waits behind at most one export page, however many exports are running.
   */
  private readonly serializeLane: OpSemaphore;
  /**
   * wiki-v2 issue 1094: the same for import-class work (zip pages, the import pre-pass ops, single-file imports): at
   * most one import op is ever queued on (or holding) the converter, so a write waits behind at most one, however many
   * imports run. Taken after the budget's admission, so a batch waiting for its refill never holds it.
   */
  private readonly importLane: OpSemaphore;
  /** One conversion queued or running per principal. Entries are dropped when idle. */
  private readonly principals = new Map<string, OpSemaphore>();
  /** wiki-v2 issue 1032: the child that converts (loading or ready), and the idle hot spares (loading or ready). */
  private active: ConverterChild | null = null;
  private spares: ConverterChild[] = [];
  /** wiki-v2 issue 1032: no new spare before this (monotonic ms) after one failed to start. */
  private spareRetryAt = Number.NEGATIVE_INFINITY;
  /** wiki-v2 issue 1032: principal → when its exit cooldown ends (monotonic ms). */
  private readonly cooldowns = new Map<string, number>();
  /** wiki-v2 issue 1032: principal → when its recent abnormal exits happened (monotonic ms, oldest first, within the window). */
  private readonly strikes = new Map<string, number[]>();
  /**
   * wiki-v2 issue 1032: principal → when its latest import-class abnormal exit happened (monotonic ms), within the breaker
   * window, oldest first. The breaker counts these principals, never their exits. wiki-v2 issue 1094: at most
   * `importExitsMax` of them (a tripped breaker refuses nobody, so new principals keep arriving).
   */
  private readonly importExits = new Map<string, number>();
  private readonly importExitsMax: number;
  /**
   * wiki-v2 issue 1094: the active child's failed starts in a row, and no new launch before `startRetryAt` (monotonic
   * ms). Reset by a load.
   */
  private startFailures = 0;
  private startRetryAt = Number.NEGATIVE_INFINITY;
  private readonly startBackoff: { baseMs: number; maxMs: number };
  private readonly platform: NodeJS.Platform;
  private nextId = 1;
  private spawnedCount = 0;

  constructor(
    private readonly limits: Readonly<ContentParseLimits> = CONTENT_PARSE_LIMITS,
    private readonly spawn: SpawnConverter = spawnContentParseChild,
    /** #642/#716 M7: the per-key converter-time budget (injectable with its own clock, for tests). */
    private readonly budget: ConversionBudget = new ConversionBudget(limits),
    options: ContentParsePoolOptions = {},
  ) {
    // `smallAgingMs`: a large waiter that has waited that long is served before a small one, unless that small one has
    // already waited out a large conversion (#731, see CONTENT_PARSE_LIMITS).
    // #716: a reload after a kill pauses the waiters' clocks (credited up to `reloadCreditMs` each), see `convert`.
    const pauseCreditMs = limits.reloadCreditMs;
    this.slot = new OpSemaphore(1, limits.waitMs, { agingMs: limits.smallAgingMs, pauseCreditMs });
    this.serializeLane = new OpSemaphore(1, limits.waitMs, { pauseCreditMs });
    this.importLane = new OpSemaphore(1, limits.waitMs, { pauseCreditMs });
    this.platform = options.platform ?? process.platform;
    this.startBackoff = options.startBackoff ?? { baseMs: START_BACKOFF_MS, maxMs: START_BACKOFF_MAX_MS };
    this.importExitsMax = Math.max(options.importExitsMax ?? IMPORT_EXITS_MAX, limits.importBreakerPrincipals);
  }

  /** HTML or Markdown → ProseMirror JSON, under `queue`'s turn, wait and budget. */
  async parse(content: string, format: ParseFormat, queue: ConversionQueue): Promise<Record<string, unknown>> {
    const { maxNodes, maxChars } = this.limits;
    const req = { op: 'to-json', format, content, maxNodes, maxChars } as const;
    return (await this.convert(req, queue, `format=${format}`)) as Record<string, unknown>;
  }

  /**
   * wiki-v2 issue 1032: an imported page — `parse`, then (in the child) its title, plain text and Yjs state
   * (editor-compat/import/import-page.ts). The reply is unchecked here: `parseImportPage` checks it. wiki-v2 issue
   * 1055: always import class, as `runChildOp`'s import ops are, whatever class the caller's queue names.
   */
  async parsePage(content: string, format: ParseFormat, queue: ConversionQueue, page: ImportPageOptions): Promise<unknown> {
    const { maxNodes, maxChars } = this.limits;
    const req = { op: 'to-json', format, content, maxNodes, maxChars, page } as const;
    return this.convert(req, { ...queue, class: 'import' }, `format=${format} page=1`);
  }

  /**
   * Markdown → HTML only (the importers rewrite the HTML before it is parsed). `maxChars` lowers the cap on the
   * HTML's length for this call (an importer bounds it by its own input cap); it never raises it past the limit.
   */
  async toHtml(markdown: string, queue: ConversionQueue, maxChars?: number): Promise<string> {
    const cap = Math.min(maxChars ?? this.limits.maxChars, this.limits.maxChars);
    const req = { op: 'markdown-to-html', content: markdown, maxChars: cap } as const;
    return (await this.convert(req, queue, 'op=markdown-to-html')) as string;
  }

  /**
   * #716: a stored page (ProseMirror JSON) → the native export's HTML or Markdown, in the converter. Never a
   * small/urgent turn, and through the serialize lane (above). Output past `maxChars` is 422 like any other bound.
   * Stored content that does not serialize is the server's fault, not the caller's: 500, never the 400 "Invalid
   * content format".
   */
  async serialize(json: unknown, format: ParseFormat, queue: ConversionQueue): Promise<string> {
    const req = { op: 'serialize', format, json, maxChars: this.limits.maxChars } as const;
    try {
      return (await this.convert(req, queue, `op=serialize format=${format}`)) as string;
    } catch (err) {
      if (err instanceof BadRequestException) {
        this.logger.error(`CONTENT_SERIALIZE_FAILED principal=${queue.principal} format=${format}: answered 500`);
        throw new InternalServerErrorException('The page could not be converted for export.');
      }
      throw err;
    }
  }

  /**
   * wiki-v2 issue 1032: run an op a lazily loaded child module serves (`ChildOpName`: the import pre-pass ops), under
   * `queue`'s turn, wait and budget, like any conversion. An import op is always import class (struck and cooled down
   * per principal, fenced by the data-cap canary, through the import lane, never small). `payload` crosses to the child with 'advanced' serialization (structured
   * clone); the result comes back the same way. `maxChars` lowers the op's output cap for this call (never past the
   * limit). An op whose module the child could not load answers 503 `engine_busy` (`CONVERTER_OP_UNAVAILABLE`), never
   * a main-thread fallback.
   */
  async runChildOp(
    op: ChildOpName,
    payload: unknown,
    queue: ConversionQueue,
    options: { maxChars?: number } = {},
  ): Promise<unknown> {
    const cap = Math.min(options.maxChars ?? this.limits.maxChars, this.limits.maxChars);
    const cls: ConversionClass = IMPORT_OPS.has(op) ? 'import' : (queue.class ?? 'edit');
    return this.convert({ op, payload, maxChars: cap }, { ...queue, class: cls }, `op=${op}`);
  }

  /** #642: the key's converter time left, in ms, refilled to now (may be negative). Drops a bucket that is full again. */
  budgetLeft(key: string, now?: number): number {
    return this.budget.left(key, now);
  }

  /** How many keys hold a bucket below capacity (tests, diagnostics). */
  get budgetKeys(): number {
    return this.budget.size;
  }

  /** wiki-v2 issue 1032: ms until `principal`'s exit cooldown ends (0: none). */
  cooldownLeft(principal: string, now = performance.now()): number {
    const until = this.cooldowns.get(principal);
    if (until === undefined) return 0;
    if (until <= now) {
      this.cooldowns.delete(principal);
      return 0;
    }
    return until - now;
  }

  /** wiki-v2 issue 1032: `principal`'s import-class abnormal exits within the strike window (`exitCooldownMs`). */
  strikesOf(principal: string, now = performance.now()): number {
    const list = this.strikes.get(principal);
    if (!list) return 0;
    while (list.length > 0 && list[0] <= now - this.limits.exitCooldownMs) list.shift();
    if (list.length === 0) this.strikes.delete(principal);
    return list.length;
  }

  /**
   * wiki-v2 issue 1032: ms until the import breaker closes again (0: closed). It is tripped while
   * `importBreakerPrincipals` distinct principals have an import-class abnormal exit within the window, until the N-th
   * most recent of them leaves it. wiki-v2 issue 1094: tripped, it refuses nobody (`attribute` fences the offenders), so
   * the map is bounded by `importExitsMax` instead.
   */
  importBreakerWaitMs(now = performance.now()): number {
    const { importBreakerPrincipals: n, importBreakerWindowMs: windowMs } = this.limits;
    for (const [principal, at] of this.importExits) if (at <= now - windowMs) this.importExits.delete(principal);
    if (this.importExits.size < n) return 0;
    const latestFirst = [...this.importExits.values()].sort((a, b) => b - a);
    return Math.max(0, latestFirst[n - 1] + windowMs - now);
  }

  /** wiki-v2 issue 1032: distinct principals with an import-class abnormal exit within the breaker window. */
  get importExitPrincipals(): number {
    this.importBreakerWaitMs();
    return this.importExits.size;
  }

  /** wiki-v2 issue 1094: whether an import op holds the import lane (tests, diagnostics). */
  get importLaneHeld(): boolean {
    return this.importLane.inUse > 0;
  }

  /** wiki-v2 issue 1032: how many converter children have been started (tests, diagnostics). */
  get spawned(): number {
    return this.spawnedCount;
  }

  /** wiki-v2 issue 1032: the op the active child is working on, and for whom; null when idle (tests, diagnostics). */
  get inflight(): Readonly<ChildInflight> | null {
    return this.active?.inflight ?? null;
  }

  /** wiki-v2 issue 1032: idle hot spares that have loaded (tests, diagnostics). */
  get readySpares(): number {
    return this.spares.filter((s) => s.isReady && !s.dead).length;
  }

  /**
   * One conversion under `queue`: admission against the budget (keyed `queue.budgetKey ?? queue.principal`), the
   * principal's own turn, then the converter. `what` is for logs only. A new child op calls this with its request.
   * wiki-v2 issue 1035: a queue's `signal` (a zip import's deadline) ends the wait at once with its reason; the
   * abandoned conversion never reaches the converter (`convertInTurn`), and one already running finishes within the
   * converter's deadline, its result discarded.
   */
  protected convert(req: DistributiveOmit<ParseRequest, 'id'>, queue: ConversionQueue, what: string): Promise<unknown> {
    const { signal } = queue;
    if (!signal) return this.convertInTurn(req, queue, what);
    if (signal.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
      const onAbort = () => reject(signal.reason);
      signal.addEventListener('abort', onAbort, { once: true });
      this.convertInTurn(req, queue, what)
        .then(resolve, reject)
        .finally(() => signal.removeEventListener('abort', onAbort));
    });
  }

  private async convertInTurn(req: DistributiveOmit<ParseRequest, 'id'>, queue: ConversionQueue, what: string): Promise<unknown> {
    const { principal } = queue;
    const budgetKey = queue.budgetKey ?? principal;
    const batch = queue.batch === true;
    // Not narrowed on `batch`: this project's non-strict compiler settings collapse that union to `never`.
    const turn = batch ? (queue as BatchConversionQueue).budgetTurn : undefined;
    const cls: ConversionClass = queue.class === 'import' ? 'import' : 'edit';
    // #716: a serialization carries JSON, not `content`: it counts 0 bytes here and is never small (below).
    const serializing = req.op === 'serialize';
    const bytes = Buffer.byteLength(String(('content' in req ? req.content : '') ?? ''), 'utf8');
    // #716: a small interactive input waits ahead of larger ones, and that is all: the same wait and deadline as every
    // conversion (a shorter deadline of its own turned a contended-CPU edit into a non-retryable 422). An export
    // serialization is never small: its cost is the stored page's, which no input size here measures. wiki-v2 issue 1032:
    // nor is import-class work.
    const small = !batch && !serializing && cls === 'edit' && bytes <= this.limits.smallInputBytes;
    const waitMs = queue.waitMs ?? this.limits.waitMs;
    const deadlineMs = this.limits.deadlineMs;
    // wiki-v2 #736: the admission wait is on the monotonic clock too, like the deadline (#734): a wall-clock step
    // backward would otherwise lengthen a queued request's wait past `waitMs` (and a step forward cut it short).
    const admitBy = performance.now() + waitMs;
    const left = () => Math.max(0, admitBy - performance.now());
    const context = `${what} bytes=${bytes}${small ? ' class=small' : ''}${cls === 'import' ? ' class=import' : ''}`;
    const admit = () => this.budget.admit(budgetKey, { batch, turn, left, context });
    // wiki-v2 issue 1032: the exit cooldown, a stopped batch, and the import-class fences; checked again at each step.
    const gate = () => this.gate(principal, cls, turn, context);
    gate();
    this.budget.prune();
    // #642: refused before it queues — an over-budget key never waits in line, nor holds its own turn.
    await admit();

    let own = this.principals.get(principal);
    if (!own) {
      own = new OpSemaphore(1, waitMs);
      this.principals.set(principal, own);
    }
    const forgetIfIdle = (sem: OpSemaphore) => {
      // Idle means nobody holds it and nobody waits (a release hands the slot to a waiter synchronously).
      if (sem.inUse === 0 && this.principals.get(principal) === sem) this.principals.delete(principal);
    };
    try {
      const releaseOwn = await own.acquire(left());
      let reload: Promise<unknown> | null = null;
      try {
        // Again once it is this key's turn: its own previous conversion (just settled) may have spent the budget, or
        // (wiki-v2 issue 1032) ended the child.
        gate();
        await admit();
        if (turn) turn.admitted = true; // later conversions of this batch are charged, never gated (bar #716 I3)
        // #716: an export serialization queues for the converter only through its lane of one (never urgent).
        // wiki-v2 issue 1094: so does import-class work, through its own (on the class, never `batch`: a zip export is a
        // batch of edit class). Taken after `admit`, so a batch waiting for its refill never holds it.
        const lane = cls === 'import' ? this.importLane : serializing ? this.serializeLane : null;
        const releaseLane = lane ? await lane.acquire(left()) : null;
        let releaseSlot: () => void;
        try {
          // wiki-v2 issue 1094: an import abandoned while it waited for the lane hands it on at once, unconverted.
          if (lane === this.importLane) queue.signal?.throwIfAborted();
          releaseSlot = await this.slot.acquire(left(), { urgent: small });
        } catch (err) {
          releaseLane?.();
          throw err;
        }
        const releaseWorker = () => {
          releaseSlot(); // the converter first: a write already waiting for it goes ahead of the next serialization or import
          releaseLane?.();
        };
        try {
          // wiki-v2 issue 1032: a cooldown may have started while this waited for the converter (wiki-v2 issue 1094: the
          // import breaker's fence, too).
          gate();
          queue.signal?.throwIfAborted(); // wiki-v2 issue 1035: a conversion abandoned at its deadline never runs
          const inflight: ChildInflight = { op: req.op, principal, cls };
          const run = await this.run({ ...req, id: this.nextId++ } as ParseRequest, deadlineMs, inflight);
          reload = run.reload;
          // #642: charged on settle — the conversion's own wall time (a killed one up to its kill)…
          this.budget.charge(budgetKey, run.ms, turn);
          if (reload) {
            // …and the reload it caused, once the replacement child is ready.
            const reloadFrom = performance.now();
            void reload.then(() => this.budget.charge(budgetKey, Math.ceil(elapsedSince(reloadFrom)), turn));
          }
          // wiki-v2 issue 1032: an import-class op that ended the child is charged to its principal (strikes, batch, import breaker).
          if (isAttributableExit(run.outcome)) this.attribute(principal, cls, turn, req.op, run.outcome);
          return this.settle(run.outcome, run.ms, deadlineMs, `principal=${principal} ${context} ms=${run.ms}`);
        } finally {
          // #716: a conversion that cost the converter (with no ready spare) hands the slot on only once the
          // replacement is ready, so the next caller spends the reload inside its wait (bounded, and counted), never
          // after it. Registered before the turn's release below, so a waiting newcomer still goes ahead of this
          // principal's next conversion. The reload is nobody's conversion, so it does not count against the waiters'
          // waits (each is credited up to `reloadCreditMs`): a wait counts the conversions ahead of it, never a
          // recovery folded into every wait. wiki-v2 issue 1032: a ready hot spare takes over at once, so there is no reload.
          if (reload) {
            this.slot.pause();
            this.serializeLane.pause();
            this.importLane.pause(); // wiki-v2 issue 1094
            void reload.then(() => {
              this.slot.resume();
              this.serializeLane.resume();
              this.importLane.resume();
              releaseWorker();
            });
          } else releaseWorker();
        }
      } finally {
        if (reload) {
          // #642: this conversion cost the converter. Its principal keeps its own turn until the replacement is ready,
          // so the reload is spent by whoever waits for the slot meanwhile, never by this principal's next
          // conversion ahead of them. The answer itself is not held back.
          const sem = own;
          void reload.then(() => {
            releaseOwn();
            forgetIfIdle(sem);
          });
        } else {
          releaseOwn();
        }
      }
    } catch (err) {
      if (err instanceof OpSemaphoreTimeout) {
        this.logger.warn(
          `CONTENT_PARSE_BUSY principal=${principal} ${context}: no conversion slot within ${waitMs} ms; answered 503 engine_busy`,
        );
        throw new ContentParseBusyException();
      }
      throw err;
    } finally {
      forgetIfIdle(own);
    }
  }

  /** Stop every converter child (tests, shutdown). The next conversion starts a new one. */
  async close(): Promise<void> {
    const children = [this.active, ...this.spares].filter((c): c is ConverterChild => c !== null);
    this.active = null;
    this.spares = [];
    for (const child of children) child.kill('close');
    // Bounded: a SIGKILLed child is gone at once; never hang a shutdown on one that is not.
    let timer: NodeJS.Timeout | undefined;
    const bound = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, 5_000);
    });
    await Promise.race([Promise.all(children.map((child) => child.exited)), bound]);
    clearTimeout(timer);
  }

  /**
   * wiki-v2 issue 1032: refuse what may not run now. Edit-class work is never refused here. Import-class work: a batch
   * whose op ended the child, or a principal in its exit cooldown (wiki-v2 issue 1094: the import breaker's fence is
   * that cooldown): 429 `conversion_budget_exhausted` + Retry-After; while the active child's data cap is missing: 503
   * + Retry-After. The import breaker refuses nobody here (wiki-v2 issue 1094).
   */
  private gate(principal: string, cls: ConversionClass, turn: BatchBudgetTurn | undefined, context: string): void {
    if (cls !== 'import') return;
    const now = performance.now();
    const cool = this.cooldownLeft(principal, now);
    if (turn?.exited) {
      const retryAfter = retryAfterSec(cool || this.limits.exitCooldownMs);
      this.logger.warn(
        `CONVERTER_BATCH_STOPPED principal=${principal} ${context}: an earlier conversion of this batch ended the converter; answered 429 conversion_budget_exhausted retryAfter=${retryAfter}`,
      );
      throw new ConversionBudgetExhaustedException(
        retryAfter,
        // wiki-v2 issue 1055: what happened, not the budget's text
        `an earlier page of this import stopped the content converter, so the import was stopped; retry in ${retryAfter} s`,
      );
    }
    if (cool > 0) {
      const retryAfter = retryAfterSec(cool);
      this.logger.warn(
        `CONVERTER_EXIT_COOLDOWN principal=${principal} ${context}: an earlier conversion of this principal ended the converter; answered 429 conversion_budget_exhausted retryAfter=${retryAfter}`,
      );
      throw new ConversionBudgetExhaustedException(
        retryAfter,
        // wiki-v2 issue 1055: what happened, not the budget's text
        `an earlier conversion from this account stopped the content converter; retry in ${retryAfter} s`,
      );
    }
    if (this.active?.isReady && this.fenced(this.active)) {
      this.logger.warn(`CONVERTER_IMPORTS_FENCED reason=rlimit principal=${principal} ${context}: answered 503 engine_busy`);
      throw new ConverterImportsUnavailableException(60, 'rlimit');
    }
  }

  /**
   * wiki-v2 issue 1032: charge an import-class op that ended the child to its principal (a strike; the K-th starts its
   * cooldown), its batch (stop), and the import breaker (one entry per principal). An edit-class exit is charged
   * nothing here: editors are never struck or cooled down (the budget bounds them); CONVERTER_CHILD_EXIT logs it.
   * wiki-v2 issue 1094: the exit that trips the breaker fences every principal in its window, and while it stays tripped
   * each exit fences its own principal at once (`fence`); `background` never.
   */
  private attribute(
    principal: string,
    cls: ConversionClass,
    turn: BatchBudgetTurn | undefined,
    op: string,
    outcome: Outcome,
  ): void {
    if (cls !== 'import') return;
    const now = performance.now();
    const failure = outcome as { reason: string };
    const reason = failure.reason === 'deadline' ? 'deadline' : failure.reason === 'heap' ? 'memory' : 'exit';
    // A strike; the `exitStrikes`-th within the window starts the cooldown. Honest oversize ends the child like any over-limit input,
    // so the first strikes keep their plain 422/503; repeated killing is what is refused. The shared actorless key is
    // never struck: one stray failure must not stop every actorless conversion.
    const windowMs = principal === 'background' ? 0 : this.limits.exitCooldownMs;
    let strikes = '-';
    let cooldownMs = 0;
    if (windowMs > 0) {
      if (this.strikes.size > 1_024) for (const key of [...this.strikes.keys()]) this.strikesOf(key, now);
      if (this.cooldowns.size > 1_024) for (const key of [...this.cooldowns.keys()]) this.cooldownLeft(key, now);
      const count = this.strikesOf(principal, now) + 1;
      if (count >= this.limits.exitStrikes) {
        cooldownMs = windowMs;
        this.coolDown(principal, now);
      } else {
        const list = this.strikes.get(principal) ?? [];
        list.push(now);
        this.strikes.set(principal, list);
      }
      strikes = `${count}/${this.limits.exitStrikes}`;
    }
    if (turn) turn.exited = true;
    // The breaker: one entry per principal (its latest exit), so repeating raises no count.
    const wasTripped = this.importBreakerWaitMs(now) > 0; // also drops the principals past the window
    this.importExits.delete(principal); // re-inserted last: the map stays in exit order
    this.importExits.set(principal, now);
    // wiki-v2 issue 1094: bounded; the oldest go first, never the N most recent the breaker reads.
    for (const key of this.importExits.keys()) {
      if (this.importExits.size <= this.importExitsMax) break;
      this.importExits.delete(key);
    }
    const principals = `${this.importExits.size}/${this.limits.importBreakerPrincipals}`;
    let fenced: string[] = [];
    if (!wasTripped && this.importBreakerWaitMs(now) > 0) {
      this.logger.error(
        `CONVERTER_IMPORT_BREAKER_TRIPPED principals=${this.importExits.size} windowMs=${this.limits.importBreakerWindowMs}: the principals in the window are fenced (their imports answer 429 for the exit cooldown); other imports and edits continue`,
      );
      fenced = [...this.importExits.keys()];
    } else if (wasTripped) fenced = [principal];
    for (const key of fenced) if (this.fence(key, now) && key === principal) cooldownMs = this.limits.exitCooldownMs;
    this.logger.warn(
      `CONVERTER_EXIT_ATTRIBUTED principal=${principal} class=${cls} op=${op} reason=${reason} strikes=${strikes} cooldownMs=${cooldownMs}${turn ? ' batch=stopped' : ''} importPrincipals=${principals}`,
    );
  }

  /** wiki-v2 issue 1032: start (or extend, never shorten) `principal`'s exit cooldown, from `now`; its strikes are spent. */
  private coolDown(principal: string, now: number): void {
    const until = now + this.limits.exitCooldownMs;
    this.cooldowns.set(principal, Math.max(this.cooldowns.get(principal) ?? until, until));
    this.strikes.delete(principal);
  }

  /**
   * wiki-v2 issue 1094: the tripped import breaker's fence: `principal`'s exit cooldown, logged once per fence. Never the
   * shared `background` key (nor anyone with no cooldown configured). Whether it fenced.
   */
  private fence(principal: string, now: number): boolean {
    if (principal === 'background' || !(this.limits.exitCooldownMs > 0)) return false;
    this.coolDown(principal, now);
    this.logger.warn(
      `CONVERTER_IMPORT_BREAKER_OPEN principal=${principal} cooldownMs=${this.limits.exitCooldownMs}: fenced by the tripped import breaker; its imports answer 429 until the cooldown ends, everyone else's continue`,
    );
    return true;
  }

  /** The caller's answer for one outcome. `context` is for logs only: sizes and ids, never content. */
  private settle(outcome: Outcome, ms: number, deadlineMs: number, context: string): unknown {
    if (outcome.ok) {
      if (ms > deadlineMs / 2) {
        this.logger.warn(`CONTENT_PARSE_SLOW ${context} nodes=${outcome.nodes ?? '-'}: over half the ${deadlineMs} ms deadline`);
      }
      return outcome.result;
    }
    // Explicit: this project's non-strict compiler settings do not narrow on the `ok` literal.
    const failure = outcome as Exclude<Outcome, { ok: true }>;
    switch (failure.reason) {
      case 'invalid':
        throw new BadRequestException('Invalid content format');
      case 'too_complex':
      case 'deadline':
      case 'heap': {
        const why =
          failure.reason === 'too_complex'
            ? failure.detail
            : failure.reason === 'deadline'
              ? `deadline lateMs=${(failure as { lateMs: number }).lateMs}`
              : failure.reason;
        const limit = failure.reason === 'too_complex' ? (failure as { limit?: number }).limit : undefined;
        this.logger.warn(
          `CONTENT_PARSE_TOO_COMPLEX reason=${why}${limit !== undefined ? ` limit=${limit}` : ''} ${context}: answered 422 content_too_complex`,
        );
        // wiki-v2 issue 1032: an import bound that names its limit is worded here, from the detail and the number alone.
        throw new ContentTooComplexException(
          failure.reason === 'too_complex' ? importBoundMessage(failure.detail as ImportBoundDetail, limit) : undefined,
        );
      }
      case 'exited':
        this.logger.error(`CONTENT_PARSE_WORKER_CRASHED ${context}: answered 503 engine_busy; the next conversion gets another converter`);
        // wiki-v2 issue 1080: this content ended the converter, so retrying it unchanged is likely to end it again
        throw new ContentParseBusyException(
          'the content converter stopped while converting this content, so it was not applied; if it happens again, split it into smaller pages',
        );
      // wiki-v2 issue 1032: not the input's doing, so never attributed (no strike, no breaker): retryable as it stands.
      case 'killed':
        this.logger.error(
          `CONTENT_PARSE_WORKER_CRASHED reason=killed ${context}: ended by a SIGKILL the engine did not send (no memory-limit signature); answered 503 engine_busy, not attributed`,
        );
        throw new ContentParseBusyException();
      case 'unsent':
        this.logger.error(
          `CONTENT_PARSE_WORKER_CRASHED reason=unsent ${context}: the request never reached the converter; answered 503 engine_busy, not attributed`,
        );
        throw new ContentParseBusyException();
      case 'fenced':
        this.logger.warn(`CONVERTER_IMPORTS_FENCED reason=rlimit ${context}: answered 503 engine_busy`);
        throw new ConverterImportsUnavailableException(60, 'rlimit');
      case 'unavailable':
        // no child could start (already logged as CONTENT_PARSE_WORKER_START_FAILED), or (a reply, with its id) the
        // child could not load the op's module (wiki-v2 issue 1032)
        if ('id' in failure) this.logger.error(`CONVERTER_OP_UNAVAILABLE ${context}: answered 503 engine_busy`);
        throw new ContentParseBusyException();
      // wiki-v2 issue 1055: a reply whose reason the engine does not know is the converter's fault, never the input's:
      // 503, not attributed, the child kept. Its reason is not logged (sizes and ids only).
      default:
        this.logger.error(
          `CONTENT_PARSE_WORKER_CRASHED reason=bad_reply ${context}: the converter answered with a reply the engine does not know; answered 503 engine_busy`,
        );
        throw new ContentParseBusyException();
    }
  }

  /** wiki-v2 issue 1032: whether import-class work is refused on this child: on Linux, unless its canary proved the cap. */
  private fenced(child: ConverterChild): boolean {
    return this.platform === 'linux' && !(child.canary?.checked === true && child.canary.ok === true);
  }

  /**
   * Hand one request to the (started) child and wait for its reply, the deadline, or the child's death. `ms` is the
   * conversion's own time, from dispatch: loading a new child counts toward neither it nor the deadline.
   */
  private async run(req: ParseRequest, deadlineMs: number, inflight: ChildInflight): Promise<Run> {
    let child: ConverterChild;
    try {
      child = await this.ready();
    } catch (err) {
      this.logger.error(`CONTENT_PARSE_WORKER_START_FAILED: ${(err as Error).message}; answered 503 engine_busy`);
      return { outcome: { ok: false, reason: 'unavailable' }, ms: 0, reload: null };
    }
    // wiki-v2 issue 1032: the first import-class request after a (re)start learns the canary here.
    if (inflight.cls === 'import' && this.fenced(child)) return { outcome: { ok: false, reason: 'fenced' }, ms: 0, reload: null };
    // #734: one MONOTONIC clock for the deadline and the charge. The wall clock can step backward (NTP/chrony
    // makestep, a host correction), which would postpone the kill by the step and hold the one converter past ADR
    // 0031's bound, and would undercharge the conversion.
    const dispatched = performance.now();
    child.inflight = inflight;
    return new Promise((resolve) => {
      let settled = false;
      const finish = (outcome: Outcome, discard: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        offMessage();
        offExit();
        // A deadline kill is recorded with the request it was for, before the request lets go of the child.
        if (!outcome.ok && (outcome as { reason: string }).reason === 'deadline') child.kill('deadline');
        child.inflight = null;
        const reload = discard ? this.replace(child) : null;
        resolve({ outcome, ms: Math.ceil(elapsedSince(dispatched)), reload });
      };
      const offMessage = child.onMessage((m) => {
        if ('id' in m && m.id === req.id) finish(m, false);
      });
      // Its death, once its stderr has been read: a memory signature is `heap`, a SIGKILL from outside the engine
      // `killed` (wiki-v2 issue 1032: not attributed), else `exited`.
      const offExit = child.onExit((exit) =>
        finish({ ok: false, reason: exit.reason === 'memory' ? 'heap' : exit.reason === 'killed' ? 'killed' : 'exited' }, true),
      );
      // The timer runs on this (main) thread, so it fires late by the event loop's lag; `lateMs` logs by how much.
      // #734: it can also fire about 1 ms EARLY (libuv starts it from its cached, ms-truncated loop time), so it
      // re-arms for the remainder: a conversion is never killed, or charged, before its full deadline, and, the clock
      // being monotonic, never killed later than the deadline plus that lag. The kill is SIGKILL (wiki-v2 issue 1032).
      let timer: NodeJS.Timeout;
      const arm = (ms: number) => {
        timer = setTimeout(() => {
          const elapsed = elapsedSince(dispatched);
          if (elapsed < deadlineMs) return arm(Math.ceil(deadlineMs - elapsed));
          finish({ ok: false, reason: 'deadline', lateMs: Math.round(elapsed - deadlineMs) }, true);
        }, ms);
      };
      arm(deadlineMs);
      // wiki-v2 issue 1032: a send the channel refused never reached the child: `unsent`, not the request's doing.
      child.send(req, () => finish({ ok: false, reason: 'unsent' }, true));
    });
  }

  /**
   * The active child, loaded: the current one, else a hot spare promoted at once (wiki-v2 issue 1032), else a new one.
   * Never throws (a launch failure is a rejected promise). Keeps the spares topped up beside a ready active child.
   * wiki-v2 issue 1094: after a failed start, no new child is launched until the backoff ends (`startFailed`): a
   * rejection at once, so the caller answers 503 without waiting `startupMs` on a launch that keeps failing.
   */
  private ready(): Promise<ConverterChild> {
    const current = this.active;
    if (current && !current.dead) {
      if (current.isReady) this.ensureSpares();
      return current.ready;
    }
    let chosen: ConverterChild;
    try {
      const spare = this.promoteSpare();
      const waitMs = this.startRetryAt - performance.now();
      if (!spare && waitMs > 0) {
        return Promise.reject(new Error(`not launched: backing off ${Math.ceil(waitMs)} ms after a failed start`));
      }
      chosen = spare ?? this.spawnChild('active');
    } catch (err) {
      this.startFailed();
      return Promise.reject(err);
    }
    this.active = chosen;
    chosen.ready.then(
      () => {
        this.startFailures = 0; // wiki-v2 issue 1094: a load ends the backoff
        this.startRetryAt = Number.NEGATIVE_INFINITY;
        if (this.active === chosen) this.ensureSpares();
      },
      (err: Error & { retired?: boolean }) => {
        if (!err.retired) this.startFailed();
      },
    );
    return chosen.ready;
  }

  /** wiki-v2 issue 1094: the active child failed to start: back off (base, doubling per failure in a row, to the cap). */
  private startFailed(): void {
    const { baseMs, maxMs } = this.startBackoff;
    const delayMs = Math.min(maxMs, baseMs * 2 ** Math.min(this.startFailures, 16));
    this.startFailures++;
    this.startRetryAt = performance.now() + delayMs;
    this.logger.error(`CONVERTER_START_BACKOFF delayMs=${delayMs}: the converter failed to start; conversions answer 503 engine_busy until the next try`);
  }

  /** wiki-v2 issue 1032: take a spare out of the pool to be the active child: a loaded one first, else the oldest loading. */
  private promoteSpare(): ConverterChild | null {
    this.spares = this.spares.filter((s) => !s.dead);
    if (this.spares.length === 0) return null;
    const loaded = this.spares.findIndex((s) => s.isReady);
    const [spare] = this.spares.splice(loaded >= 0 ? loaded : 0, 1);
    this.logger.log(`CONVERTER_SPARE_PROMOTED pid=${spare.pid} ready=${spare.isReady}`);
    return spare;
  }

  /** wiki-v2 issue 1032: start spares up to `spareChildren`, only beside a loaded active child (never two loads at once at boot). */
  private ensureSpares(): void {
    if (!this.active?.isReady || performance.now() < this.spareRetryAt) return;
    this.spares = this.spares.filter((s) => !s.dead);
    while (this.spares.length < this.limits.spareChildren) {
      try {
        this.spares.push(this.spawnChild('spare'));
      } catch (err) {
        this.logger.error(`CONTENT_PARSE_WORKER_START_FAILED role=spare: ${(err as Error).message}`);
        this.spareRetryAt = performance.now() + SPARE_RETRY_MS;
        return;
      }
    }
  }

  /** Launch one child and watch it load (its ready message and canary, within `startupMs`) and exit. */
  private spawnChild(role: 'active' | 'spare'): ConverterChild {
    const { memoryMb, dataCapMb, startupMs } = this.limits;
    const proc = this.spawn({ memoryMb, dataCapMb });
    this.spawnedCount++;
    const child = new ConverterChild(proc, (line) => this.logger.warn(`CONVERTER_STDERR pid=${proc.pid} ${line}`));
    child.ready = new Promise<ConverterChild>((resolve, reject) => {
      const fail = (err: Error) => {
        clearTimeout(timer);
        offMessage();
        offExit();
        this.discard(child);
        reject(err);
      };
      const offMessage = child.onMessage((m) => {
        if (!('ready' in m) || m.ready !== true) return;
        clearTimeout(timer);
        offMessage();
        offExit();
        child.isReady = true;
        child.canary = m.canary ?? null;
        this.reportCanary(child);
        resolve(child);
      });
      const offExit = child.onExit((exit) =>
        fail(
          Object.assign(new Error(`the converter exited (code ${exit.code}, signal ${exit.signal}) while loading`), {
            retired: exit.retired, // stopped on purpose (close()): nothing to report
          }),
        ),
      );
      const timer = setTimeout(() => fail(new Error(`the converter did not load within ${startupMs} ms`)), startupMs);
    });
    child.ready.catch((err: Error & { retired?: boolean }) => {
      // An active child's failure is answered (and logged) by the request awaiting it; a retired one is not a failure.
      if (role !== 'spare' || err.retired) return;
      this.logger.error(`CONTENT_PARSE_WORKER_START_FAILED role=spare: ${err.message}`);
      this.spareRetryAt = performance.now() + SPARE_RETRY_MS;
    });
    child.onExit((exit) => {
      if (this.active === child) this.active = null;
      this.spares = this.spares.filter((s) => s !== child);
      if (exit.retired) return;
      const blame = exit.blame;
      const line =
        `CONVERTER_CHILD_EXIT reason=${exit.reason} op=${blame?.op ?? 'idle'} principal=${blame?.principal ?? '-'}` +
        ` class=${blame?.cls ?? '-'} role=${role} pid=${child.pid} code=${exit.code} signal=${exit.signal}`;
      if (blame) this.logger.error(line);
      else this.logger.warn(line);
    });
    return child;
  }

  /**
   * wiki-v2 issue 1032: log the child's canary once per spawn. On Linux, CONVERTER_RLIMIT_OK when the cap is in place
   * (the positive signal a post-release check reads; silence proves nothing, since the child starts on first use) and
   * CONVERTER_RLIMIT_MISSING when it is not; debug elsewhere.
   */
  private reportCanary(child: ConverterChild): void {
    const canary = child.canary;
    if (this.platform !== 'linux') {
      this.logger.debug(`CONVERTER_RLIMIT_UNCHECKED platform=${this.platform} pid=${child.pid}: the data cap is enforced on Linux only`);
      return;
    }
    if (canary?.checked === true && canary.ok === true) {
      this.logger.log(`CONVERTER_RLIMIT_OK pid=${child.pid} dataCapMb=${this.limits.dataCapMb}`);
      return;
    }
    this.logger.error(
      `CONVERTER_RLIMIT_MISSING pid=${child.pid} dataCapMb=${this.limits.dataCapMb} reason=${canary?.reason ?? 'no canary report'}: import-class conversions are refused 503 while this child is active; edits continue`,
    );
  }

  /**
   * Drop a child a job killed or lost, and put its replacement in place now: a loaded hot spare at once (wiki-v2
   * wiki-v2 issue 1032: returns null, no reload), else a child loading — the promise settles once it is ready or has failed to
   * start, bounded by `startupMs` (never rejects), so the next caller does not pay the load (~0.5–3.5 s) after its wait.
   */
  private replace(child: ConverterChild): Promise<void> | null {
    this.discard(child);
    if (child.retired) return null; // stopped by close(): no replacement
    const next = this.ready();
    if (this.active?.isReady) {
      next.catch(() => undefined);
      return null;
    }
    return next.then(
      () => undefined,
      (err: Error & { retired?: boolean }) => {
        if (!err.retired) this.logger.error(`CONTENT_PARSE_WORKER_START_FAILED: ${err.message}; the next conversion tries again`);
      },
    );
  }

  /** Forget a child and SIGKILL it (a deadline kill was already recorded as such). */
  private discard(child: ConverterChild): void {
    if (this.active === child) this.active = null;
    this.spares = this.spares.filter((s) => s !== child);
    child.kill('discard');
  }
}

const pool = new ContentParsePool();

interface ConversionQueueBase {
  /** Whose turn it takes: one conversion queued or running per principal. */
  principal: string;
  /** How long it may wait for its turn, in total. Absent: the pool's `waitMs`. */
  waitMs?: number;
  /**
   * #716: the budget key to admit and charge under, when it differs from the turn (`principal`): e.g. an export's
   * `user:<id>:export`, so a human's exports spend their own bucket but still take that human's one turn.
   */
  budgetKey?: string;
  /**
   * wiki-v2 issue 1032: what the conversion is for (default `edit`). `import` work is struck and cooled down per principal
   * (and fenced by the tripped import breaker, wiki-v2 issue 1094), refused 503 as a class while the converter's data cap
   * is missing, goes through the import lane (wiki-v2 issue 1094), and is never a small/urgent turn. The
   * zip import's `batchConversion` queue is import class; a single-file import passes `requestQueue({ class: 'import' })`.
   */
  class?: ConversionClass;
  /**
   * wiki-v2 issue 1035: ends the wait (the zip import's deadline, import-deadline.ts): a conversion still waiting for its
   * turn is rejected at once with the signal's reason, and never runs.
   */
  signal?: AbortSignal;
}

/** An interactive conversion: an empty budget is refused at once (429). */
export interface InteractiveConversionQueue extends ConversionQueueBase {
  batch?: false;
}

/**
 * #642: work nobody waits on a response for: an empty budget is waited out within `waitMs`, not refused. Always carries
 * its `budgetTurn` (#716 M9: a batch without one would be gated on every conversion of the import).
 */
export interface BatchConversionQueue extends ConversionQueueBase {
  batch: true;
  budgetTurn: BatchBudgetTurn;
}

/** Whose turn a conversion takes, how long it may wait for it, and how its budget is gated. */
export type ConversionQueue = InteractiveConversionQueue | BatchConversionQueue;

/** A human's admission key: the one key their requests, imports and validations all take their turn under (#642). */
export function userConversionKey(userId: string): string {
  return `user:${userId}`;
}

/**
 * #716 I6: the key of a human the platform names by their PLATFORM identity because they have no Docmost user yet. Not
 * exempt: their own bucket, never the shared `background` key.
 */
export function identityConversionKey(identityId: string): string {
  return `identity:${identityId}`;
}

/** #716 I6: the key an east-west caller's human converts under: their Docmost user, else their platform identity. */
export function humanConversionKey(userId?: string | null, identityId?: string | null): string | undefined {
  if (userId) return userConversionKey(userId);
  if (identityId) return identityConversionKey(identityId);
  return undefined;
}

/**
 * The queue for work nobody waits on a response for (the zip import's queue job), with the batch wait. It takes the
 * turn of the human who started it (`userId`), so their import and their requests are one principal, not two; work
 * no human started names its own unit (`id`, e.g. `file-task:<id>`). wiki-v2 issue 1032: import class, and its turn is
 * stopped (429) once one of its conversions ends the converter. wiki-v2 issue 1055: a caller that is not an import names
 * its class (the zip export: `edit`).
 */
export function batchConversion(
  id: string,
  userId?: string | null,
  options: { signal?: AbortSignal; class?: ConversionClass } = {}, // wiki-v2 issue 1035: the import's deadline
): BatchConversionQueue {
  return {
    principal: userId ? userConversionKey(userId) : `batch:${id}`,
    waitMs: CONTENT_PARSE_LIMITS.batchWaitMs,
    batch: true,
    budgetTurn: { admitted: false, overdraftMs: 0 },
    class: options.class ?? 'import',
    ...(options.signal ? { signal: options.signal } : {}),
  };
}

/**
 * An east-west call made FOR a human (validate-content: the platform names the acting human): conversions run inside
 * `fn` take that human's turn, with the interactive wait. `key` is ready-made (`humanConversionKey`). Without one, `fn`
 * runs with no override (the request queue below).
 */
const onBehalfOf = new AsyncLocalStorage<string>();
export function convertOnBehalfOf<T>(key: string | null | undefined, fn: () => Promise<T>): Promise<T> {
  return key ? onBehalfOf.run(key, fn) : fn();
}

/**
 * A request's queue: its actor, with the interactive wait — or the human an east-west caller named
 * (`convertOnBehalfOf`). Only work with neither shares the one `background` key. wiki-v2 issue 1032: `options.class` marks
 * the request's conversions (`import` for a single-file import); absent, they are edits.
 */
export function requestQueue(options: { class?: ConversionClass } = {}): ConversionQueue {
  const cls = options.class === 'import' ? ({ class: 'import' } as const) : {};
  const named = onBehalfOf.getStore();
  if (named) return { principal: named, waitMs: CONTENT_PARSE_LIMITS.waitMs, ...cls };
  const ctx = ClsServiceManager.getClsService()?.get<AuditContext>(AUDIT_CONTEXT_KEY);
  // #716 M8: the ONE key helper, whatever `actorType` says, so a human's requests can never split from their imports
  // and validations into two turns and two buckets.
  const principal = ctx?.actorId ? userConversionKey(ctx.actorId) : 'background';
  return { principal, waitMs: CONTENT_PARSE_LIMITS.waitMs, ...cls };
}

/**
 * Convert untrusted HTML or Markdown to ProseMirror JSON, off the event loop. Throws `BadRequestException('Invalid
 * content format')` for content that does not convert, `ContentTooComplexException` (422) past the bounds,
 * `ContentParseBusyException` (503) when no conversion can run in time, and `ConversionBudgetExhaustedException` (429)
 * when the caller's worker-time budget is spent (#642). This call never writes anything.
 */
export function parseUntrustedContent(
  content: string,
  format: ParseFormat,
  queue: ConversionQueue = requestQueue(),
): Promise<Record<string, unknown>> {
  return pool.parse(content, format, queue);
}

/**
 * wiki-v2 issue 1032: an imported page's conversion with its stored forms built in the child (`ContentParsePool.parsePage`),
 * same bounds and errors. Call it through editor-compat/import/import-format-engine.ts `parseImportPage`, which checks
 * the reply.
 */
export function convertImportPage(
  content: string,
  format: ParseFormat,
  queue: ConversionQueue,
  page: ImportPageOptions,
): Promise<unknown> {
  return pool.parsePage(content, format, queue, page);
}

/**
 * Convert untrusted Markdown to HTML, off the event loop, with the same bounds and errors. `options.maxChars` lowers
 * the cap on the HTML's length for this call (never past `CONTENT_PARSE_LIMITS.maxChars`).
 */
export function untrustedMarkdownToHtml(
  markdown: string,
  queue: ConversionQueue = requestQueue(),
  options: { maxChars?: number } = {},
): Promise<string> {
  return pool.toHtml(markdown, queue, options.maxChars);
}

/**
 * #716: serialize a stored page for the native export, off the event loop (`ContentParsePool.serialize`). The export
 * names its queue (`editor-compat/export/export-conversion.ts`): the human's turn, their own `:export` budget key.
 */
export function serializePageContent(json: unknown, format: ParseFormat, queue: ConversionQueue): Promise<string> {
  return pool.serialize(json, format, queue);
}

/**
 * wiki-v2 issue 1032: run an import pre-pass op (`ChildOpName`: `import-refs`, `import-attachments`, `import-format`,
 * `import-metadata`) in the converter child, with the same bounds and errors as a conversion
 * (`ContentParsePool.runChildOp`). Always import class. The zip import passes its `batchConversion` queue; a
 * single-file import its request queue (the default).
 */
export function runImportOp(
  op: ChildOpName,
  payload: unknown,
  queue: ConversionQueue = requestQueue({ class: 'import' }),
  options: { maxChars?: number } = {},
): Promise<unknown> {
  return pool.runChildOp(op, payload, queue, options);
}

/** Stop the shared converter children (tests). */
export function closeContentParser(): Promise<void> {
  return pool.close();
}
