/**
 * wiki-v2 issues 1032 and 1094 — what an import-class converter exit costs its principal. Fork-owned.
 *
 * Extracted from `ContentParsePool` (wiki-v2 issue 1105) so it is tested on its own, against an injected clock, with no
 * child process. The pool decides WHEN an exit is charged here (an import-class op whose input ended the child); this
 * decides WHAT it costs:
 *   - strikes: the `exitStrikes`-th exit of one principal within `exitCooldownMs` starts that principal's exit
 *     cooldown (its import work answers 429 for `exitCooldownMs`); the strikes before it cost nothing;
 *   - the import breaker: tripped while `importBreakerPrincipals` DISTINCT principals have an exit within
 *     `importBreakerWindowMs` (one principal repeating meets only its own strikes). The exit that trips it fences every
 *     principal in the window, and while it stays tripped each exit fences its own principal at once. A fence is the
 *     exit cooldown, so it outlives the breaker; the breaker itself refuses nobody (#1094);
 *   - the shared `background` key is never struck or fenced (the pool also refuses its import-class work outright).
 * Every instant is on the injected monotonic clock (wiki-v2 #736), never the wall clock.
 */
import { Logger } from '@nestjs/common';

export interface ImportExitLimits {
  /** The strike window, and the cooldown a principal's `exitStrikes`-th exit (or a fence) starts. 0: never. */
  exitCooldownMs: number;
  /** Exits per principal within `exitCooldownMs` that start its cooldown (the K-th does). */
  exitStrikes: number;
  /** Distinct principals with an exit within `importBreakerWindowMs` that trip the breaker (the N-th does). */
  importBreakerPrincipals: number;
  /** The breaker's sliding window. */
  importBreakerWindowMs: number;
}

/** How the input ended the child: a memory death, the deadline's kill, or any other exit. */
export type ImportExitReason = 'memory' | 'deadline' | 'exit';

export interface ImportExitPolicyOptions {
  /** Milliseconds on a monotonic clock. Default: `performance.now()`. */
  now?: () => number;
  /** The most principals the breaker remembers (the oldest go first); never below `importBreakerPrincipals`. */
  exitsMax?: number;
}

/** The most principals the import breaker remembers by default (#1094). */
export const IMPORT_EXITS_MAX = 1_024;
/** Past this many entries, a strike or cooldown map is swept of expired ones before it grows. */
const SWEEP_ABOVE = 1_024;
const BACKGROUND = 'background';

export class ImportExitPolicy {
  private readonly logger = new Logger('ContentParse');
  /** principal → when its exit cooldown ends. */
  private readonly cooldowns = new Map<string, number>();
  /** principal → its exits within the strike window, oldest first. */
  private readonly strikes = new Map<string, number[]>();
  /** principal → its latest exit within the breaker window; insertion order is exit order (oldest first). */
  private readonly exits = new Map<string, number>();
  private readonly exitsMax: number;
  private readonly now: () => number;

  constructor(
    private readonly limits: Readonly<ImportExitLimits>,
    options: ImportExitPolicyOptions = {},
  ) {
    this.now = options.now ?? (() => performance.now());
    this.exitsMax = Math.max(options.exitsMax ?? IMPORT_EXITS_MAX, limits.importBreakerPrincipals);
  }

  /** ms until `principal`'s exit cooldown ends (0: none). */
  cooldownLeft(principal: string, now = this.now()): number {
    const until = this.cooldowns.get(principal);
    if (until === undefined) return 0;
    if (until <= now) {
      this.cooldowns.delete(principal);
      return 0;
    }
    return until - now;
  }

  /** `principal`'s exits within the strike window. */
  strikesOf(principal: string, now = this.now()): number {
    const list = this.strikes.get(principal);
    if (!list) return 0;
    while (list.length > 0 && list[0] <= now - this.limits.exitCooldownMs) list.shift();
    if (list.length === 0) this.strikes.delete(principal);
    return list.length;
  }

  /**
   * ms until the breaker closes again (0: closed): it stays tripped until the N-th most recent principal in the window
   * leaves it. Drops the principals past the window.
   */
  breakerWaitMs(now = this.now()): number {
    const { importBreakerPrincipals: n, importBreakerWindowMs: windowMs } = this.limits;
    for (const [principal, at] of this.exits) if (at <= now - windowMs) this.exits.delete(principal);
    if (this.exits.size < n) return 0;
    const latestFirst = [...this.exits.values()].sort((a, b) => b - a);
    return Math.max(0, latestFirst[n - 1] + windowMs - now);
  }

  /** The principals with an exit within the breaker window, oldest exit first (tests, diagnostics). */
  breakerPrincipals(now = this.now()): string[] {
    this.breakerWaitMs(now);
    return [...this.exits.keys()];
  }

  /**
   * Charge one import-class exit to `principal`: a strike (the K-th starts its cooldown), and its entry in the
   * breaker, which may fence it (and, on the trip, everyone in the window). `op` and `batch` are for the log line.
   */
  attribute(principal: string, op: string, reason: ImportExitReason, batch: boolean): void {
    const now = this.now();
    const struck = principal !== BACKGROUND && this.limits.exitCooldownMs > 0;
    let strikes = '-';
    let cooldownMs = 0;
    if (struck) {
      if (this.strikes.size > SWEEP_ABOVE) for (const key of [...this.strikes.keys()]) this.strikesOf(key, now);
      if (this.cooldowns.size > SWEEP_ABOVE) for (const key of [...this.cooldowns.keys()]) this.cooldownLeft(key, now);
      const count = this.strikesOf(principal, now) + 1;
      if (count >= this.limits.exitStrikes) {
        cooldownMs = this.limits.exitCooldownMs;
        this.coolDown(principal, now);
      } else {
        const list = this.strikes.get(principal) ?? [];
        list.push(now);
        this.strikes.set(principal, list);
      }
      strikes = `${count}/${this.limits.exitStrikes}`;
    }
    // One entry per principal (its latest exit), so repeating raises no count.
    const wasTripped = this.breakerWaitMs(now) > 0;
    this.exits.delete(principal); // re-inserted last: the map stays in exit order
    this.exits.set(principal, now);
    for (const key of this.exits.keys()) {
      if (this.exits.size <= this.exitsMax) break;
      this.exits.delete(key); // the oldest first, never the N most recent the breaker reads
    }
    const principals = `${this.exits.size}/${this.limits.importBreakerPrincipals}`;
    let fenced: string[] = [];
    if (!wasTripped && this.breakerWaitMs(now) > 0) {
      this.logger.error(
        `CONVERTER_IMPORT_BREAKER_TRIPPED principals=${this.exits.size} windowMs=${this.limits.importBreakerWindowMs}: the principals in the window are fenced (their imports answer 429 for the exit cooldown); other imports and edits continue`,
      );
      fenced = [...this.exits.keys()];
    } else if (wasTripped) fenced = [principal];
    for (const key of fenced) if (this.fence(key, now) && key === principal) cooldownMs = this.limits.exitCooldownMs;
    this.logger.warn(
      `CONVERTER_EXIT_ATTRIBUTED principal=${principal} class=import op=${op} reason=${reason} strikes=${strikes} cooldownMs=${cooldownMs}${batch ? ' batch=stopped' : ''} importPrincipals=${principals}`,
    );
  }

  /** Start (or extend, never shorten) `principal`'s exit cooldown from `now`; its strikes are spent. */
  private coolDown(principal: string, now: number): void {
    const until = now + this.limits.exitCooldownMs;
    this.cooldowns.set(principal, Math.max(this.cooldowns.get(principal) ?? until, until));
    this.strikes.delete(principal);
  }

  /** The tripped breaker's fence: `principal`'s exit cooldown, logged once per fence. Whether it fenced. */
  private fence(principal: string, now: number): boolean {
    if (principal === BACKGROUND || !(this.limits.exitCooldownMs > 0)) return false;
    this.coolDown(principal, now);
    this.logger.warn(
      `CONVERTER_IMPORT_BREAKER_OPEN principal=${principal} cooldownMs=${this.limits.exitCooldownMs}: fenced by the tripped import breaker; its imports answer 429 until the cooldown ends, everyone else's continue`,
    );
    return true;
  }
}
