// The limit rules in plain JavaScript, for anyone who wants to simulate an agent.
// tests/contract.test.mjs replays random days against LassoVault.sol to keep both equal.
// Amounts are BigInt in token base units.

export const MAX_STRIKES = 3;
export const ACTIVE_DAY_DIVISOR = 4n;

export const newAgent = ({ start, max, cleanDays, day }) => ({
  start, max, cleanDays, day,
  limit: start, streak: 0, strikes: 0, spent: 0n,
  blockedToday: false, paused: false, paid: 0, blocked: 0, totalPaid: 0n,
});

/** Close the stored day if `day` is later. Idle days neither help nor hurt. */
export function rollTo(a, day) {
  if (a.day === day) return a;
  const n = { ...a, day, spent: 0n, blockedToday: false };
  if (a.blockedToday || a.spent * ACTIVE_DAY_DIVISOR < a.limit) return n;
  n.strikes = 0;
  if (a.limit >= a.max) return { ...n, streak: 0 };
  n.streak = a.streak + 1;
  if (n.streak >= a.cleanDays) {
    n.limit = a.limit * 2n > a.max ? a.max : a.limit * 2n;
    n.streak = 0;
  }
  return n;
}

/** Returns { ok, reason, agent }. reason is "recipient" or "limit" when blocked. */
export function requestPay(agent, { amount, allowed, day }) {
  const a = rollTo(agent, day);
  const reason = !allowed ? "recipient" : a.spent + amount > a.limit ? "limit" : null;
  if (!reason)
    return { ok: true, reason, agent: { ...a, spent: a.spent + amount, paid: a.paid + 1, totalPaid: a.totalPaid + amount } };
  const half = a.limit / 2n;
  const strikes = a.strikes + 1;
  return {
    ok: false, reason,
    agent: {
      ...a, strikes, streak: 0, blockedToday: true, blocked: a.blocked + 1,
      limit: half < a.start ? a.start : half,
      paused: strikes >= MAX_STRIKES,
    },
  };
}
