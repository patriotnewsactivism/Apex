// Public webinar throttles.
//
// The public webinar router (/api/webinar/public) is reachable by anyone who
// has a webinar link. Three of its routes spend money on every call: the Anam
// avatar session (a paid streaming token) and the two LLM routes (presenter
// chat and attendee questions). Until verified attendee re-entry and hard
// minute limits land (issue #448), these sliding-window limits cap how fast a
// single address, and a single webinar as a whole, can spend.
//
// Limits are per process and in memory. They are a spend brake, not identity:
// a restart clears them, and they do not replace the attendee checks in #448.

export interface WindowLimit {
  limit: number;
  windowMs: number;
}

export class SlidingWindowLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly rule: WindowLimit,
    private readonly maxKeys = 20_000,
  ) {}

  /** Records an attempt for `key` and reports whether it is within the limit. */
  take(key: string, now = Date.now()): boolean {
    if (this.rule.limit <= 0) return false;
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < this.rule.windowMs);
    if (recent.length >= this.rule.limit) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(key, recent);
    if (this.hits.size > this.maxKeys) this.prune(now);
    return true;
  }

  /** Drops keys whose attempts have all aged out of the window. */
  prune(now = Date.now()): void {
    for (const [key, times] of this.hits) {
      if (times.every((t) => now - t >= this.rule.windowMs)) this.hits.delete(key);
    }
  }

  get size(): number {
    return this.hits.size;
  }
}

const HOUR = 60 * 60_000;

function envInt(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const value = Number(raw);
  return Number.isInteger(value) && value >= 0 ? value : fallback;
}

export interface WebinarThrottles {
  avatarPerIp: SlidingWindowLimiter;
  avatarPerWebinar: SlidingWindowLimiter;
  llmPerIp: SlidingWindowLimiter;
  llmPerWebinar: SlidingWindowLimiter;
}

/**
 * Builds the limiters from the environment. Defaults: 6 avatar sessions per
 * address and 60 per webinar each hour; 60 presenter/question calls per
 * address and 600 per webinar each hour. Setting a limit to 0 closes that
 * route. Invalid values fall back to the default rather than opening it.
 */
export function createWebinarThrottles(env: NodeJS.ProcessEnv = process.env): WebinarThrottles {
  return {
    avatarPerIp: new SlidingWindowLimiter({ limit: envInt(env, 'APEX_WEBINAR_AVATAR_PER_IP_HOURLY', 6), windowMs: HOUR }),
    avatarPerWebinar: new SlidingWindowLimiter({ limit: envInt(env, 'APEX_WEBINAR_AVATAR_PER_WEBINAR_HOURLY', 60), windowMs: HOUR }),
    llmPerIp: new SlidingWindowLimiter({ limit: envInt(env, 'APEX_WEBINAR_LLM_PER_IP_HOURLY', 60), windowMs: HOUR }),
    llmPerWebinar: new SlidingWindowLimiter({ limit: envInt(env, 'APEX_WEBINAR_LLM_PER_WEBINAR_HOURLY', 600), windowMs: HOUR }),
  };
}

/** Normalizes the client address used as a limiter key. */
export function clientKey(ip: string | undefined): string {
  return String(ip ?? 'unknown').slice(0, 64);
}
