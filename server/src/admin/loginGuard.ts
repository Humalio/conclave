/**
 * Sign-in limits for the console (docs/threat-model.md, "Console sign-in"). Failures are counted three ways over the same
 * window: per client address, per username and address together, and per username across every address. Only the first
 * two refuse anything, so wrong passwords sent for "admin" from many addresses cannot lock the admin out. The
 * per-username count is the signal that a name is under attack: from then on each address gets a stricter budget for that name, so a
 * rotating attacker gets a few guesses per address, and the real owner, signing in with the right password and code from
 * an address that has not failed, still gets in. Raising the alert when a name goes under attack is also done here.
 */
import type { RateLimit } from '../db/rateLimit.js';
import type { Audit } from '../audit/audit.js';
import type { Db } from '../db/db.js';

export const IP_METRIC = 'admin_login_fail_ip';
export const PAIR_METRIC = 'admin_login_fail_pair';
export const USER_METRIC = 'admin_login_fail';
/** Failures a name may collect (from all addresses, in the window) before it counts as under attack. Same window and figure as the other limits. */
export const ATTACK_AT = 10;
export const IP_MAX = 10;
export const PAIR_MAX = 10;
/** The budget one address has for a name that is under attack. */
export const PAIR_MAX_UNDER_ATTACK = 3;

const pairOf = (username: string, ip: string) => `${username}|${ip}`;

export class LoginGuard {
  constructor(private readonly limit: RateLimit, private readonly audit: Audit, private readonly db: Db) {}

  underAttack(username: string, now = Date.now()): boolean { return this.limit.state(username, USER_METRIC, now).count >= ATTACK_AT; }

  /** Whether this address may try this name now, and for how long it may not. */
  check(username: string, ip: string, now = Date.now()): { blocked: boolean; underAttack: boolean; retryAfterMs: number } {
    const underAttack = this.underAttack(username, now);
    const byIp = this.limit.state(`ip:${ip}`, IP_METRIC, now), byPair = this.limit.state(pairOf(username, ip), PAIR_METRIC, now);
    const ipOut = byIp.count >= IP_MAX, pairOut = byPair.count >= (underAttack ? PAIR_MAX_UNDER_ATTACK : PAIR_MAX);
    return { blocked: ipOut || pairOut, underAttack, retryAfterMs: Math.max(ipOut ? byIp.retryAfterMs : 0, pairOut ? byPair.retryAfterMs : 0) };
  }

  /** A wrong password or code. `countIp` is false for a failure that is not a guess at the sign-in page (a wrong code after a right password). */
  fail(username: string, ip: string, now = Date.now(), countIp = true): void {
    const before = this.limit.state(username, USER_METRIC, now).count;
    this.limit.fail(username, USER_METRIC, now);
    this.limit.fail(pairOf(username, ip), PAIR_METRIC, now);
    if (countIp) this.limit.fail(`ip:${ip}`, IP_METRIC, now);
    if (before < ATTACK_AT && before + 1 >= ATTACK_AT) {
      // One alert for the window: the audit log folds repeats of the same type and subject.
      this.audit.alert('warning', 'admin_login_attack', username, { count: before + 1, window_minutes: 10, last_source: ip, addresses: this.addresses(username, now) });
    }
  }

  /** A proven password and code: the failures this address made against this name no longer count. The name's own count runs out with the window. */
  succeed(username: string, ip: string): void { this.limit.clear(pairOf(username, ip), PAIR_METRIC); }

  /** The signed-in admin changes their own password or runs a destructive act: only this address's own failures against the name count. */
  blockedForSession(username: string, ip: string, now = Date.now()): boolean { return this.limit.state(pairOf(username, ip), PAIR_METRIC, now).count >= PAIR_MAX; }

  failForSession(username: string, ip: string, now = Date.now()): void { this.fail(username, ip, now, false); }

  /** After a password change the earlier guesses at the old password no longer matter, from any address. */
  clearName(username: string, ip: string): void { this.limit.clear(username, USER_METRIC); this.limit.clear(pairOf(username, ip), PAIR_METRIC); }

  /** How many addresses have failed against this name in the window. */
  private addresses(username: string, now: number): number {
    const pre = `${username}|`;
    return (this.db.prepare('SELECT COUNT(DISTINCT scope) n FROM usage_counters WHERE metric=? AND substr(scope,1,?)=? AND window_start>?').get(PAIR_METRIC, pre.length, pre, now - 10 * 60_000) as { n: number }).n;
  }
}
