'use strict';
/**
 * limits.js — in-memory sliding-window rate limiter.
 * Per process: it resets on restart and is not shared between instances. That is fine for a single
 * container; use Redis or the proxy's limiter if you ever run several.
 */
function makeLimiter(windowMs) {
  const hits = new Map();
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [k, arr] of hits) { const keep = arr.filter((t) => now - t < windowMs); keep.length ? hits.set(k, keep) : hits.delete(k); }
  }, Math.max(windowMs, 60000));
  timer.unref();
  return {
    /** Returns { ok, retryAfter } and records the hit when allowed. */
    take(key, max) {
      const now = Date.now();
      const arr = (hits.get(key) || []).filter((t) => now - t < windowMs);
      if (arr.length >= max) { hits.set(key, arr); return { ok: false, retryAfter: Math.max(1, Math.ceil((arr[0] + windowMs - now) / 1000)) }; }
      arr.push(now); hits.set(key, arr);
      return { ok: true, retryAfter: 0 };
    },
    reset() { hits.clear(); },
  };
}

const minute = makeLimiter(60 * 1000);
const hour = makeLimiter(60 * 60 * 1000);
const quarter = makeLimiter(15 * 60 * 1000);

class RateLimited extends Error { constructor(msg, retryAfter) { super(msg); this.status = 429; this.retryAfter = retryAfter; } }

/** Throws RateLimited when the key has used its allowance. */
function enforce(limiter, key, max, message) {
  const r = limiter.take(key, max);
  if (!r.ok) throw new RateLimited(message, r.retryAfter);
}

module.exports = { minute, hour, quarter, enforce, RateLimited };
