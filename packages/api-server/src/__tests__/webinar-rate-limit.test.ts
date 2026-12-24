import { describe, expect, it } from 'vitest';
import { SlidingWindowLimiter, clientKey, createWebinarThrottles } from '../webinar-rate-limit.js';

describe('SlidingWindowLimiter', () => {
  it('allows up to the limit inside the window, then refuses', () => {
    const limiter = new SlidingWindowLimiter({ limit: 2, windowMs: 1_000 });
    expect(limiter.take('a', 0)).toBe(true);
    expect(limiter.take('a', 10)).toBe(true);
    expect(limiter.take('a', 20)).toBe(false);
    expect(limiter.take('b', 20)).toBe(true);
  });

  it('frees capacity once earlier attempts age out', () => {
    const limiter = new SlidingWindowLimiter({ limit: 1, windowMs: 1_000 });
    expect(limiter.take('a', 0)).toBe(true);
    expect(limiter.take('a', 999)).toBe(false);
    expect(limiter.take('a', 1_000)).toBe(true);
  });

  it('a limit of 0 closes the route', () => {
    const limiter = new SlidingWindowLimiter({ limit: 0, windowMs: 1_000 });
    expect(limiter.take('a', 0)).toBe(false);
  });

  it('prunes keys whose attempts have expired so memory stays bounded', () => {
    const limiter = new SlidingWindowLimiter({ limit: 5, windowMs: 100 }, 3);
    for (let i = 0; i < 4; i += 1) limiter.take(`ip-${i}`, 0);
    limiter.take('late', 500);
    expect(limiter.size).toBe(1);
  });
});

describe('createWebinarThrottles', () => {
  it('uses safe defaults when nothing is configured', () => {
    const t = createWebinarThrottles({});
    for (let i = 0; i < 6; i += 1) expect(t.avatarPerIp.take('ip', 0)).toBe(true);
    expect(t.avatarPerIp.take('ip', 0)).toBe(false);
  });

  it('honours overrides and ignores invalid values instead of opening the route', () => {
    const t = createWebinarThrottles({ APEX_WEBINAR_AVATAR_PER_IP_HOURLY: '1', APEX_WEBINAR_LLM_PER_IP_HOURLY: 'lots' });
    expect(t.avatarPerIp.take('ip', 0)).toBe(true);
    expect(t.avatarPerIp.take('ip', 0)).toBe(false);
    for (let i = 0; i < 60; i += 1) expect(t.llmPerIp.take('ip', 0)).toBe(true);
    expect(t.llmPerIp.take('ip', 0)).toBe(false);
  });

  it('clientKey bounds the key length', () => {
    expect(clientKey(undefined)).toBe('unknown');
    expect(clientKey('x'.repeat(100))).toHaveLength(64);
  });
});
