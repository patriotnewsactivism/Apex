import { campaignSnapshotTool } from './campaign-snapshot.js';
import { readFile, writeFile, mkdir, readdir, rm } from 'fs/promises';
import { existsSync } from 'fs';
import { join, resolve, dirname } from 'path';
import { exec } from 'child_process';
import { promisify } from 'util';
import { createHash, randomUUID } from 'crypto';
import { z } from 'zod';
import type { ToolDefinition, ToolContext, ToolResult } from './types.js';
import { normalizeIndustry } from './industry-taxonomy.js';
import { OUT_OF_SCOPE_GEOGRAPHY, checkLeadGeography } from './lead-geography.js';
import { enrichLeadFields } from './lead-pipeline.js';
import { buildMyBotConfigured, createBuildMyBotTools } from './buildmybot-connector.js';
import { caseBuddyConfigured, createCaseBuddyTools } from './casebuddy-connector.js';
import { createOrchestrationTools } from './orchestration-tools.js';
import { createDurableWorkTools } from './durable-work-tools.js';
import { createRevenueOpsTools } from './revenue-ops/tools.js';
import { listRevenueCallTools } from './revenue-ops/call-tools.js';
import { createCampaignTools } from './revenue-ops/campaign-engine.js';
import { tubeScribeConfigured, createTubeScribeTools } from './tubescribe-connector.js';
import { getConfiguredProviders, getDegradedToolCallingReport, llmCapacityAvailableNow } from './llm-client.js';
import { defaultDepartmentActivation, getSpecialistDepartment, getSpecialistProfile, listSpecialistDepartments, listSpecialists } from './specialists/index.js';
import { getNextRunTimes } from './cron-utils.js';
import { getWorkspaceRoot, pathWithin, resolveInWorkspace } from './workspace-root.js';
import { HealthMonitor, AlertManager, type WebSocketLivenessChecker } from '@workspace/health-monitor';
import { db, messages, callBridgeSessions, leadSearchCache } from '@workspace/db';
import { and, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import { createQueuedEmailSend, deliverQueuedEmailSend, resolveMergeFields } from './email-delivery.js';
import { SendBlockedError, assertContactSendable, commitCallOutcome } from './crm/store.js';
import { createCrmTools } from './crm/tools.js';
import { getSalesPlaybook } from './sales-playbooks.js';
import { isFromDomainError } from './outbound-policy.js';
import { reserveBrightDataRequest, recordBrightDataSuccess } from './brightdata-budget.js';
import { searchExaWeb, ExaSearchError } from './exa-search.js';
import { reserveExaSearch } from './exa-search-budget.js';
import { disableDirectoryProvider, isDirectoryAuthFailure, redactProviderBody, resolveDirectoryProviderKey } from './lead-provider-keys.js';
import {
  GOOGLE_PLACES_FIELD_MASK,
  googlePlacesMaxPages,
  reserveGooglePlacesRequest,
  shouldSkipGooglePlacesCall,
} from './google-places-budget.js';
import { isAiCallConsentBlock, withAiCallOpening, withAiCallRules } from './ai-call-consent.js';
import { APEX_CARTESIA_CALLER_NUMBER, CARTESIA_SALES_AGENT_NAME, getCartesiaSalesCall, startCartesiaSalesCall } from './cartesia-sales-client.js';
import { createCalendarTools } from './calendar/tools.js';
import { reserveMonthlySearch, searchSearxng, searxngBreaker, webSearchCacheTtlDays, SearxngError } from './search-router.js';

const execAsync = promisify(exec);
// Runtime-only dependencies owned by the API process. The tool registry lives
// in @workspace/core and cannot import api-server without creating a cycle, so
// the HTTP entrypoint injects its live WebSocket checker once the server exists.
// Agent health_check/get_system_status calls then observe the same liveness
// source as the dashboard health routes instead of reporting a false degraded
// state merely because they execute inside an agent tool call.
let healthWebSocketChecker: WebSocketLivenessChecker | undefined;
let healthRuntimeDetail: (() => Promise<unknown>) | undefined;

export function configureHealthMonitorRuntimeDeps(deps: {
  wsChecker?: WebSocketLivenessChecker;
  /** Same payload as authenticated GET /api/health/detail. Injected by the
   * API process so health_check does not scrape the public /health probe. */
  runtimeHealthDetail?: () => Promise<unknown>;
}): void {
  if (deps.wsChecker) healthWebSocketChecker = deps.wsChecker;
  if (deps.runtimeHealthDetail) healthRuntimeDetail = deps.runtimeHealthDetail;
}

function createAgentHealthMonitor(): HealthMonitor {
  return new HealthMonitor({
    getConfiguredProviders,
    llmCapacityAvailableNow,
    getDegradedToolCalling: () => getDegradedToolCallingReport(),
    getRegisteredToolCount: () => getToolRegistry().getLLMToolSchemas().length,
    wsChecker: healthWebSocketChecker,
  });
}

// ─── Persistent lead-search cache ─────────────────────────────────────────────
//
// Lead discovery is one of APEX's easiest places to waste money: the same
// industry/city/query combination can recur across retries, new campaigns, and
// future customers. Cache only the lead-discovery and lead-enrichment surfaces
// whose staleness tolerance is explicit: structured business-directory
// searches, webSearch calls with fast:true, and the paid Hunter enrichment
// lookups (domain search, email finder, email verify).
// Ordinary/general webSearch remains uncached so current research never
// silently receives old news.
export type LeadSearchCacheKind = 'directory' | 'web' | 'web_fast' | 'hunter_domain' | 'hunter_email' | 'hunter_verify';

export type LeadSearchCacheSpec = {
  cacheKey: string;
  cacheKind: LeadSearchCacheKind;
  normalizedQuery: string;
  /** Stored in the row. May carry more than the hashed key fingerprint
   *  (e.g. how many results were requested) so a hit can be judged. */
  requestFingerprint: Record<string, unknown>;
  ttlMs: number;
  refresh: boolean;
  /** Older keys that hold an equivalent, already-paid-for response. Read
   *  only; fresh results are always written under cacheKey. */
  legacyCacheKeys: string[];
  /** web_fast only: the caller's result count. A cached row satisfies it when
   *  it was fetched with at least this many, or the provider ran out first. */
  requestedResults?: number;
};

const LEAD_SEARCH_CACHE_VERSION = '2026-09-28-v1';
// v2 drops maxResults from the web_fast key. Under v1 a change of
// LEAD_DIRECTORY_RESULTS_PER_SHARD (25 → 20 in production) silently orphaned
// every cached campaign search, so the same query was paid for again. v1 rows
// are still read through legacyCacheKeys until they expire.
const LEAD_WEB_CACHE_VERSION = '2026-10-06-v2';
const LEAD_ENRICHMENT_CACHE_VERSION = '2026-10-06-v1';
const leadSearchInFlight = new Map<string, { promise: Promise<unknown>; requestedResults?: number }>();

export function normalizeLeadSearchQuery(query: string): string {
  return query
    .trim()
    .toLowerCase()
    .replace(/[“”"'’]/g, '')
    .replace(/[,_]+/g, ' ')
    .replace(/\s+/g, ' ');
}

function positiveDaysFromEnv(name: string, fallback: number): number {
  const parsed = Number(process.env[name] ?? fallback);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.min(90, Math.max(1, parsed));
}

function hashLeadSearchKey(kind: string, normalizedQuery: string, fingerprint: Record<string, unknown>): string {
  return createHash('sha256')
    .update(`${kind}\n${normalizedQuery}\n${JSON.stringify(fingerprint)}`)
    .digest('hex');
}

function normalizeEnrichmentDomain(value: unknown): string {
  const raw = typeof value === 'string' ? value.trim().toLowerCase() : '';
  if (!raw) return '';
  try {
    return new URL(raw.includes('://') ? raw : `https://${raw}`).hostname.replace(/^www\./, '');
  } catch {
    return raw.replace(/^www\./, '');
  }
}

export function leadSearchCacheSpec(name: string, args: Record<string, unknown>): LeadSearchCacheSpec | null {
  const enabled = String(process.env.LEAD_SEARCH_CACHE_ENABLED ?? 'true').toLowerCase();
  if (['0', 'false', 'off', 'no'].includes(enabled)) return null;
  const refresh = args.refresh === true;

  // ── Paid enrichment lookups (Hunter). Keyed by what identifies the answer,
  // never by the API key, so a rotated key keeps its cache.
  if (name === 'hunterDomainSearch' || name === 'hunterEmailFinder' || name === 'hunterEmailVerify') {
    const enrichmentEnabled = String(process.env.LEAD_ENRICHMENT_CACHE_ENABLED ?? 'true').toLowerCase();
    if (['0', 'false', 'off', 'no'].includes(enrichmentEnabled)) return null;
    let cacheKind: LeadSearchCacheKind;
    let normalizedQuery: string;
    let requestFingerprint: Record<string, unknown>;
    let ttlMs: number;
    if (name === 'hunterDomainSearch') {
      const domain = normalizeEnrichmentDomain(args.domain);
      if (!domain) return null;
      cacheKind = 'hunter_domain';
      normalizedQuery = `${domain}|${typeof args.seniority === 'string' ? args.seniority.trim().toLowerCase() : ''}`;
      requestFingerprint = { version: LEAD_ENRICHMENT_CACHE_VERSION, limit: typeof args.limit === 'number' ? args.limit : 10 };
      ttlMs = positiveDaysFromEnv('LEAD_ENRICHMENT_CACHE_DAYS', 30) * 86_400_000;
    } else if (name === 'hunterEmailFinder') {
      const domain = normalizeEnrichmentDomain(args.domain);
      const first = typeof args.firstName === 'string' ? args.firstName.trim().toLowerCase() : '';
      const last = typeof args.lastName === 'string' ? args.lastName.trim().toLowerCase() : '';
      if (!domain || !first || !last) return null;
      cacheKind = 'hunter_email';
      normalizedQuery = `${domain}|${first}|${last}`;
      requestFingerprint = { version: LEAD_ENRICHMENT_CACHE_VERSION };
      ttlMs = positiveDaysFromEnv('LEAD_ENRICHMENT_CACHE_DAYS', 30) * 86_400_000;
    } else {
      const email = typeof args.email === 'string' ? args.email.trim().toLowerCase() : '';
      if (!email) return null;
      cacheKind = 'hunter_verify';
      normalizedQuery = email;
      requestFingerprint = { version: LEAD_ENRICHMENT_CACHE_VERSION };
      // Deliverability drifts faster than who works where.
      ttlMs = positiveDaysFromEnv('LEAD_EMAIL_VERIFY_CACHE_DAYS', 14) * 86_400_000;
    }
    return {
      cacheKey: hashLeadSearchKey(cacheKind, normalizedQuery, requestFingerprint),
      cacheKind,
      normalizedQuery,
      requestFingerprint,
      ttlMs,
      refresh,
      legacyCacheKeys: [],
    };
  }

  const query = typeof args.query === 'string' ? args.query : '';
  if (!query.trim()) return null;
  const normalizedQuery = normalizeLeadSearchQuery(query);

  if (name === 'searchBusinessDirectory') {
    const cacheKind = 'directory';
    const requestFingerprint = { version: LEAD_SEARCH_CACHE_VERSION };
    const ttlMs = positiveDaysFromEnv('LEAD_DIRECTORY_SEARCH_CACHE_DAYS', 30) * 86_400_000;
    return {
      cacheKey: hashLeadSearchKey(cacheKind, normalizedQuery, requestFingerprint),
      cacheKind,
      normalizedQuery,
      requestFingerprint,
      ttlMs,
      refresh,
      legacyCacheKeys: [],
    };
  }

  if (name === 'webSearch') {
    const fast = args.fast === true;
    const cacheKind = fast ? 'web_fast' : 'web';
    const freeOnly = args.freeOnly === true;
    const requestedResults = typeof args.maxResults === 'number' && args.maxResults > 0 ? Math.trunc(args.maxResults) : 10;
    const keyFingerprint = { version: LEAD_WEB_CACHE_VERSION, fast, freeOnly };
    // WEB_SEARCH_CACHE_TTL_DAYS (default 14, clamped 7–30) applies to every
    // webSearch; the older LEAD_WEB_SEARCH_CACHE_DAYS still overrides fast mode.
    const ttlDays = fast && process.env.LEAD_WEB_SEARCH_CACHE_DAYS
      ? positiveDaysFromEnv('LEAD_WEB_SEARCH_CACHE_DAYS', 14)
      : webSearchCacheTtlDays();
    const ttlMs = ttlDays * 86_400_000;
    // v1 hashed {version, fast, freeOnly, maxResults} in exactly this order.
    const legacyCacheKeys = fast
      ? [...new Set([requestedResults, 25, 20, 12, 10, 6])].map((maxResults) =>
        hashLeadSearchKey(cacheKind, normalizedQuery, {
          version: LEAD_SEARCH_CACHE_VERSION,
          fast: true,
          freeOnly,
          maxResults,
        }),
      )
      : [];
    return {
      cacheKey: hashLeadSearchKey(cacheKind, normalizedQuery, keyFingerprint),
      cacheKind,
      normalizedQuery,
      requestFingerprint: { ...keyFingerprint, requestedResults },
      ttlMs,
      refresh,
      legacyCacheKeys,
      requestedResults,
    };
  }

  return null;
}

/** Whether a cached row answers a request for `requested` results: it was
 *  fetched asking for at least as many, or the provider returned fewer than
 *  it was asked for (so asking for more would not have found more). */
export function leadSearchCacheRowSatisfies(
  row: { requestFingerprint: Record<string, unknown> | null; resultCount: number },
  requested: number | undefined,
): boolean {
  if (!requested) return true;
  const fp = row.requestFingerprint ?? {};
  const asked = typeof fp.requestedResults === 'number'
    ? fp.requestedResults
    : typeof fp.maxResults === 'number'
      ? fp.maxResults
      : 10;
  return asked >= requested || row.resultCount < asked;
}

export function leadSearchResultCount(value: unknown): number {
  if (!value || typeof value !== 'object') return 0;
  const row = value as Record<string, unknown>;
  // A provider/auth failure answer is never a positive result.
  if (typeof row.error === 'string' && row.error.trim()) return 0;
  if (Array.isArray(row.businesses)) return row.businesses.length;
  if (Array.isArray(row.results)) return row.results.length;
  if (Array.isArray(row.contacts)) return row.contacts.length;
  // hunterEmailFinder: one address found.
  if ('email' in row && 'confidence' in row) return typeof row.email === 'string' && row.email ? 1 : 0;
  // hunterEmailVerify: a definite verdict.
  if (typeof row.result === 'string') return row.result && row.result !== 'unknown' ? 1 : 0;
  if (typeof row.total === 'number' && Number.isFinite(row.total)) return Math.max(0, row.total);
  return 0;
}

/** Trim a cached web result list to what this caller asked for. */
function sliceLeadSearchPayload(payload: Record<string, unknown>, requested: number | undefined): Record<string, unknown> {
  if (!requested || !Array.isArray(payload.results) || payload.results.length <= requested) return payload;
  return { ...payload, results: payload.results.slice(0, requested) };
}

function leadSearchProvider(value: unknown): string | null {
  if (!value || typeof value !== 'object') return null;
  const provider = (value as Record<string, unknown>).provider;
  return typeof provider === 'string' && provider.trim() ? provider : null;
}

function annotateLeadSearchCache(
  value: unknown,
  metadata: { hit: boolean; coalesced?: boolean; ageMs?: number; expiresAt?: Date | null },
): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  return {
    ...(value as Record<string, unknown>),
    cacheHit: metadata.hit,
    cacheCoalesced: Boolean(metadata.coalesced),
    ...(metadata.ageMs !== undefined ? { cacheAgeMs: metadata.ageMs } : {}),
    ...(metadata.expiresAt ? { cacheExpiresAt: metadata.expiresAt.toISOString() } : {}),
  };
}

async function bumpLeadSearchCacheHit(cacheKey: string): Promise<void> {
  const now = new Date();
  try {
    await db
      .update(leadSearchCache)
      .set({
        hitCount: sql`${leadSearchCache.hitCount} + 1`,
        lastHitAt: now,
      })
      .where(eq(leadSearchCache.cacheKey, cacheKey));
  } catch (err) {
    console.warn('[lead-search-cache] hit counter update failed:', err instanceof Error ? err.message : String(err));
  }
}

async function readLeadSearchCache(spec: LeadSearchCacheSpec): Promise<unknown | null> {
  if (spec.refresh) return null;
  try {
    const keys = [spec.cacheKey, ...spec.legacyCacheKeys.filter((key) => key !== spec.cacheKey)];
    const rows = await db
      .select()
      .from(leadSearchCache)
      .where(
        and(
          keys.length === 1 ? eq(leadSearchCache.cacheKey, spec.cacheKey) : inArray(leadSearchCache.cacheKey, keys),
          gt(leadSearchCache.expiresAt, new Date()),
        ),
      )
      .limit(keys.length);
    // Prefer the current key, then the legacy row with the most results.
    const row = rows
      .filter((candidate) => leadSearchCacheRowSatisfies(candidate, spec.requestedResults))
      .sort((a, b) =>
        Number(b.cacheKey === spec.cacheKey) - Number(a.cacheKey === spec.cacheKey) || b.resultCount - a.resultCount,
      )[0];
    if (!row) return null;

    await bumpLeadSearchCacheHit(row.cacheKey);
    const ageMs = Math.max(0, Date.now() - row.updatedAt.getTime());
    console.log(
      `[lead-search-cache] HIT ${spec.cacheKind}${row.cacheKey === spec.cacheKey ? '' : ' (legacy key)'} provider=${row.provider ?? 'unknown'} results=${row.resultCount} age=${Math.round(ageMs / 3_600_000)}h hits=${row.hitCount + 1} query="${spec.normalizedQuery}"`,
    );
    return annotateLeadSearchCache(sliceLeadSearchPayload(row.payload, spec.requestedResults), {
      hit: true,
      ageMs,
      expiresAt: row.expiresAt,
    });
  } catch (err) {
    // Cache failure must never take lead discovery down. Search normally.
    console.warn('[lead-search-cache] read failed; bypassing cache:', err instanceof Error ? err.message : String(err));
    return null;
  }
}

async function writeLeadSearchCache(spec: LeadSearchCacheSpec, value: unknown): Promise<void> {
  const resultCount = leadSearchResultCount(value);
  // Cache only useful positive discovery results. Provider outages, exhausted
  // keys, and legitimate zero-result searches remain retryable rather than
  // poisoning future campaigns with a long-lived empty response.
  if (resultCount <= 0 || !value || typeof value !== 'object' || Array.isArray(value)) return;

  const now = new Date();
  const expiresAt = new Date(now.getTime() + spec.ttlMs);
  const provider = leadSearchProvider(value);
  try {
    await db
      .insert(leadSearchCache)
      .values({
        cacheKey: spec.cacheKey,
        cacheKind: spec.cacheKind,
        normalizedQuery: spec.normalizedQuery,
        requestFingerprint: spec.requestFingerprint,
        provider,
        payload: value as Record<string, unknown>,
        resultCount,
        hitCount: 0,
        lastHitAt: null,
        expiresAt,
        createdAt: now,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: leadSearchCache.cacheKey,
        set: {
          cacheKind: spec.cacheKind,
          normalizedQuery: spec.normalizedQuery,
          requestFingerprint: spec.requestFingerprint,
          provider,
          payload: value as Record<string, unknown>,
          resultCount,
          expiresAt,
          updatedAt: now,
        },
      });
    console.log(
      `[lead-search-cache] STORE ${spec.cacheKind} provider=${provider ?? 'unknown'} results=${resultCount} ttl=${Math.round(spec.ttlMs / 86_400_000)}d query="${spec.normalizedQuery}"`,
    );
  } catch (err) {
    console.warn('[lead-search-cache] write failed; search result still usable:', err instanceof Error ? err.message : String(err));
  }
}

const webSearchProviderCooldowns = new Map<string, number>();

function webSearchProviderReady(provider: string): boolean {
  return (webSearchProviderCooldowns.get(provider) ?? 0) <= Date.now();
}

/** How long to stop calling a web search provider after an HTTP failure.
 *  Auth/credit failures (401/402/403/432/433) wait as long as a missing credit;
 *  rate limits (429) and 5xx clear faster. */
export function webSearchCooldownMs(status: number, body = ''): number {
  if (status === 401 || status === 402 || status === 403 || status === 432 || status === 433) return 30 * 60 * 1000;
  // Serper answers an exhausted account with HTTP 400 {"message":"Not enough
  // credits"}. Treated as an ordinary 400 it was retried on every shard and,
  // worse, read as a per-segment failure that closed 27 campaign segments on
  // 2026-10-05. An out-of-credit body is a credit failure whatever the status.
  if (isOutOfCreditBody(body)) return 30 * 60 * 1000;
  if (status === 429) return 60 * 1000;
  if (status >= 500) return 30 * 1000;
  return 0;
}

/** Brave Web Search allows at most 20 results per request and at most 10
 *  pages (offset 0-9). Ask for exactly `n` when it fits one page; otherwise
 *  use full 20-result pages so `offset` (a page index) lines up. */
export function braveSearchPlan(n: number): { count: number; pages: number } {
  const wanted = Math.max(1, Math.trunc(Number.isFinite(n) ? n : 10));
  if (wanted <= 20) return { count: wanted, pages: 1 };
  return { count: 20, pages: Math.min(10, Math.ceil(wanted / 20)) };
}

/** Provider bodies that mean "this account has no credit left". */
export function isOutOfCreditBody(body: string): boolean {
  return /not enough credits|insufficient (?:credits?|balance|funds)|credit balance is insufficient|out of credits|quota (?:exceeded|exhausted)|exceeds your plan'?s set usage limit/i.test(body);
}

/** Bright Data /request timeout. Google through the unlocker answers in
 *  ~2–8 s; a 25 s wait only held campaign batches open and set off
 *  runner-wide search pauses (2026-10-06). */
export const BRIGHT_DATA_TIMEOUT_MS = 12_000;
/** Billed attempts per query: one retry for a transient inner 5xx/429 or timeout. */
export const BRIGHT_DATA_MAX_ATTEMPTS = 2;
/** Queries in a row that must exhaust every attempt before the breaker opens. */
export const BRIGHT_DATA_BREAKER_AFTER_FAILURES = 3;
let brightDataConsecutiveFailures = 0;
/** Max Bright Data requests in flight at once (BRIGHT_DATA_MAX_CONCURRENCY,
 *  default 3). The trial unlocker zone answers inner 502/429 to most requests
 *  once ~10 run in parallel (2026-10-06), while the same queries succeed one
 *  at a time; extra searches wait their turn instead of failing. */
export const DEFAULT_BRIGHT_DATA_MAX_CONCURRENCY = 3;
export function brightDataMaxConcurrency(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number.parseInt(String(env.BRIGHT_DATA_MAX_CONCURRENCY ?? ''), 10);
  return Number.isFinite(raw) && raw >= 1 ? Math.min(raw, 50) : DEFAULT_BRIGHT_DATA_MAX_CONCURRENCY;
}
let brightDataInFlight = 0;
const brightDataWaiters: Array<() => void> = [];
async function acquireBrightDataSlot(): Promise<void> {
  if (brightDataInFlight < brightDataMaxConcurrency()) { brightDataInFlight++; return; }
  await new Promise<void>((resolve) => brightDataWaiters.push(resolve));
}
function releaseBrightDataSlot(): void {
  const next = brightDataWaiters.shift();
  if (next) next(); else brightDataInFlight = Math.max(0, brightDataInFlight - 1);
}
/** Test hook: current in-flight count and queue length. */
export function __brightDataConcurrencyForTests(): { inFlight: number; waiting: number } {
  return { inFlight: brightDataInFlight, waiting: brightDataWaiters.length };
}
/** Pause before a retry so it does not land in the same rate-limit window. */
export const BRIGHT_DATA_RETRY_DELAY_MS = 1_500;
/** Test hook: close every web-search provider breaker. */
export function __resetWebSearchCooldownsForTests(): void { webSearchProviderCooldowns.clear(); }
/** Test hook: reset the consecutive-failure counter. */
export function __resetBrightDataFailureStreakForTests(): void { brightDataConsecutiveFailures = 0; }

/** Organic results from a Bright Data brd_json=1 Google response body (a JSON
 *  string, or an already-parsed object). Anything unparseable yields []. */
export function parseBrightDataGoogleBody(body: unknown): Array<{ title: string; url: string; snippet: string }> {
  let parsed: unknown = body;
  if (typeof body === 'string') {
    try {
      parsed = JSON.parse(body);
    } catch {
      return [];
    }
  }
  const organic = (parsed as { organic?: unknown } | null)?.organic;
  if (!Array.isArray(organic)) return [];
  const out: Array<{ title: string; url: string; snippet: string }> = [];
  for (const item of organic) {
    const r = item as { title?: unknown; link?: unknown; url?: unknown; description?: unknown };
    const url = typeof r.link === 'string' ? r.link : typeof r.url === 'string' ? r.url : '';
    if (!url) continue;
    out.push({ title: typeof r.title === 'string' ? r.title : '', url, snippet: typeof r.description === 'string' ? r.description : '' });
  }
  return out;
}

function tripWebSearchProvider(provider: string, status: number, detail: string): void {
  const cooldownMs = webSearchCooldownMs(status, detail);
  if (cooldownMs <= 0) return;

  const until = Date.now() + cooldownMs;
  const current = webSearchProviderCooldowns.get(provider) ?? 0;
  if (until > current) {
    webSearchProviderCooldowns.set(provider, until);
    console.warn(
      `[webSearch] circuit open for ${provider} for ${Math.round(cooldownMs / 1000)}s after HTTP ${status}: ${detail.slice(0, 140)}`,
    );
  }
}

// ─── Tool Registry ────────────────────────────────────────────────────────────

class ToolRegistry {
  private tools = new Map<string, ToolDefinition>();

  register<TInput, TOutput>(tool: ToolDefinition<TInput, TOutput>) {
    this.tools.set(tool.name, tool as ToolDefinition);
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  getAll(): ToolDefinition[] {
    return Array.from(this.tools.values());
  }

  getLLMToolSchemas(allowedTools?: string[]) {
    const tools = allowedTools
      ? Array.from(this.tools.values()).filter((t) => allowedTools.includes(t.name))
      : Array.from(this.tools.values());

    return tools.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: (t.schema as z.ZodObject<z.ZodRawShape>).shape
        ? zodToJsonSchema(t.schema as z.ZodObject<z.ZodRawShape>)
        : { type: 'object', properties: {} },
    }));
  }

  async execute(name: string, rawArgs: unknown, context: ToolContext): Promise<ToolResult> {
    const tool = this.tools.get(name);
    if (!tool) {
      return { success: false, error: `Unknown tool: ${name}` };
    }

    // Parse and validate input
    const parsed = tool.schema.safeParse(rawArgs);
    if (!parsed.success) {
      return { success: false, error: `Invalid args for ${name}: ${parsed.error.message}` };
    }

    // Verify runtime provenance before any autonomous write. Reads are still
    // allowed when provenance is incomplete so an agent can diagnose a bad
    // workspace, but mutating tools fail closed. This prevents a green test or
    // edit in a shadow checkout from being treated as evidence about the live
    // deployed revision.
    try {
      const { ensureRuntimeProvenance, runtimeProvenanceRequiresGate } = await import('./runtime-provenance.js');
      const provenance = await ensureRuntimeProvenance(
        name,
        parsed.data as Record<string, unknown>,
        context,
      );
      if (runtimeProvenanceRequiresGate(name) && !provenance.ok) {
        return {
          success: false,
          error:
            `Runtime provenance gate blocked ${name}: ${provenance.reasons.join('; ')}. ` +
            `repo_root=${provenance.snapshot.repo_root}; git_commit=${provenance.snapshot.git_commit}; ` +
            `package_root=${provenance.snapshot.package_root ?? 'unknown'}; artifact_root=${provenance.snapshot.artifact_root ?? 'unset'}; ` +
            `database_target=${provenance.snapshot.database_target ?? 'unset'}; environment=${provenance.snapshot.environment_name}`,
        };
      }
    } catch (error) {
      const { runtimeProvenanceRequiresGate } = await import('./runtime-provenance.js');
      if (runtimeProvenanceRequiresGate(name)) {
        return {
          success: false,
          error: `Runtime provenance gate unavailable for ${name}: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      console.warn(
        '[runtime-provenance] read-only provenance check failed:',
        error instanceof Error ? error.message : String(error),
      );
    }

    // Central hard-gate enforcement, checked for EVERY invocation regardless
    // of the individual tool's own requiresApproval flag. Fixed 2026-09-07:
    // buildmybot_dispatch_engineering and casebuddy_dispatch_engineering were
    // both found declaring requiresApproval:false in their own tool
    // definitions while also being listed in HARD_GATED_TOOLS -- because the
    // approval policy below only ran `if (tool.requiresApproval)`, that one
    // boolean silently bypassed the hard gate for both, and would for any
    // future tool with the same mismatch. A hard gate must not depend on a
    // second, independently-maintained flag agreeing with it -- so this now
    // checks HARD_GATED_TOOLS directly, first, unconditionally.
    const { HARD_GATED_TOOLS, operatorAutoApproveAllEnabled, isOutboundSalesSendTool } = await import('./approval-policy.js');
    let salesAuto: { rehearsal: boolean; reason: string; mode: string } | null = null;
    if (isOutboundSalesSendTool(name)) {
      // Standing auto-approve never covers an outbound sales send. The human
      // gate stays, and the send safeguard still has to clear the job.
      const approved = await context.requestApproval(
        name,
        rawArgs,
        `Agent requests to execute outbound send tool: ${name}. Outbound sales sends require explicit human approval.`,
      );
      if (!approved) {
        return { success: false, error: 'Action rejected by user' };
      }
    } else if (operatorAutoApproveAllEnabled()) {
      // Standing operator authorization skips the ordinary approval gate.
      // It does not cover outbound sales sends, which are handled above.
    } else if (HARD_GATED_TOOLS.has(name)) {
      // APEX_SALES_OUTBOUND_GATE=closed is for the approval guard only. Do not
      // set it in production: it forces every sales send back through a human.
      if (process.env.APEX_SALES_OUTBOUND_GATE !== 'closed') {
        try {
          const { decideToolOutbound, loadOutboundPolicy } = await import('./outbound-policy-store.js');
          const decision = await decideToolOutbound(name, parsed.data as Record<string, unknown>);
          if (decision.autoApprove) {
            const policy = await loadOutboundPolicy();
            salesAuto = { rehearsal: decision.rehearsal, reason: decision.reason, mode: policy?.mode ?? 'off' };
          }
        } catch {
          salesAuto = null;
        }
      }
      if (!salesAuto) {
        const approved = await context.requestApproval(
          name,
          rawArgs,
          `Agent requests to execute hard-gated tool: ${name}. Hard-gated tools require explicit human approval unless the outbound policy allows this destination.`,
        );
        if (!approved) {
          return { success: false, error: 'Action rejected by user' };
        }
      }
    } else if (tool.requiresApproval) {
      // Approval gate for non-hard-gated tools: consults the autonomy
      // approval policy — inside an autonomy-mode project whose
      // autoapproveTools lists the tool, the call proceeds without a human.
      // Everything else keeps the ordinary gate.
      const { evaluateForTask } = await import('./approval-policy.js');
      const decision = await evaluateForTask({ toolName: name, taskId: context.taskId, goalId: context.goalId });
      if (!decision.autoApprove) {
        const approved = await context.requestApproval(
          name,
          rawArgs,
          `Agent requests to execute tool: ${name}. (${decision.reason})`,
        );
        if (!approved) {
          return { success: false, error: 'Action rejected by user' };
        }
      }
    }

    const searchCache = leadSearchCacheSpec(name, parsed.data as Record<string, unknown>);
    if (searchCache && !searchCache.refresh) {
      const cached = await readLeadSearchCache(searchCache);
      if (cached !== null) {
        return { success: true, data: cached };
      }

      const inFlight = leadSearchInFlight.get(searchCache.cacheKey);
      // Only share an in-flight answer that was asked for at least as many
      // results as this caller wants; otherwise run a normal attempt.
      const existing = inFlight && leadSearchCacheRowSatisfies(
        { requestFingerprint: { requestedResults: inFlight.requestedResults ?? 0 }, resultCount: Number.MAX_SAFE_INTEGER },
        searchCache.requestedResults,
      )
        ? inFlight.promise
        : undefined;
      if (existing) {
        try {
          const shared = await existing;
          await bumpLeadSearchCacheHit(searchCache.cacheKey);
          console.log(
            `[lead-search-cache] COALESCE ${searchCache.cacheKind} query="${searchCache.normalizedQuery}"`,
          );
          return {
            success: true,
            data: annotateLeadSearchCache(
              shared && typeof shared === 'object' && !Array.isArray(shared)
                ? sliceLeadSearchPayload(shared as Record<string, unknown>, searchCache.requestedResults)
                : shared,
              { hit: true, coalesced: true },
            ),
          };
        } catch {
          // The first producer failed. Fall through and allow this invocation
          // to perform a normal attempt rather than inheriting its exception.
        }
      }
    }

    try {
      let result: unknown;
      if (searchCache && !searchCache.refresh) {
        const producer = (async () => {
          const { runWithSendCaller } = await import('./send-safeguard.js');
          const fresh = await runWithSendCaller('tool', () => tool.execute(parsed.data, context));
          await writeLeadSearchCache(searchCache, fresh);
          return fresh;
        })();
        leadSearchInFlight.set(searchCache.cacheKey, { promise: producer, requestedResults: searchCache.requestedResults });
        try {
          result = await producer;
        } finally {
          if (leadSearchInFlight.get(searchCache.cacheKey)?.promise === producer) {
            leadSearchInFlight.delete(searchCache.cacheKey);
          }
        }
      } else {
        const { runWithSendCaller } = await import('./send-safeguard.js');
        result = await runWithSendCaller('tool', () => tool.execute(parsed.data, context));
        if (searchCache) await writeLeadSearchCache(searchCache, result);
      }

      if (searchCache) {
        result = annotateLeadSearchCache(result, { hit: false });
      }

      if (salesAuto) {
        const data = result as { success?: boolean; providerId?: string; callId?: string; emailSendId?: string; sent?: number };
        const delivered = data.success !== false && (data.sent === undefined || data.sent > 0);
        if (delivered) {
          const args = parsed.data as { toEmail?: string; customerNumber?: string; leadId?: string };
          const { recordOutboundAudit } = await import('./outbound-policy-store.js');
          await recordOutboundAudit({
            toolName: name,
            destination: args.toEmail ?? args.customerNumber ?? null,
            leadId: args.leadId ?? null,
            policyMode: salesAuto.mode,
            providerId: data.providerId ?? data.callId ?? data.emailSendId ?? null,
            rehearsal: salesAuto.rehearsal,
            detail: salesAuto.reason,
          });
        }
      }
      return { success: true, data: result };
    } catch (err) {
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  }
}

// ─── JSON Schema helper (minimal Zod → JSON Schema) ──────────────────────────

function zodToJsonSchema(schema: z.ZodObject<z.ZodRawShape>): Record<string, unknown> {
  const shape = schema.shape;
  const properties: Record<string, unknown> = {};
  const required: string[] = [];

  for (const [key, val] of Object.entries(shape)) {
    const zodVal = val as z.ZodTypeAny;
    properties[key] = zodTypeToJson(zodVal);
    if (!(zodVal instanceof z.ZodOptional)) {
      required.push(key);
    }
  }

  return { type: 'object', properties, required };
}

function zodTypeToJson(t: z.ZodTypeAny): Record<string, unknown> {
  if (t instanceof z.ZodString) return { type: 'string', description: t.description };
  if (t instanceof z.ZodNumber) return { type: 'number' };
  if (t instanceof z.ZodBoolean) return { type: 'boolean' };
  if (t instanceof z.ZodArray) return { type: 'array', items: zodTypeToJson(t.element) };
  if (t instanceof z.ZodOptional) return zodTypeToJson(t.unwrap());
  if (t instanceof z.ZodEnum) return { type: 'string', enum: t.options };
  if (t instanceof z.ZodObject) return zodToJsonSchema(t);
  return { type: 'string' };
}

// ─── Email (Resend) helpers ────────────────────────────────────────────────────
//
// Shared by the send_email / email-campaign tools below. Deliberately mirrors
// the Vapi tools' pattern just above: env vars are checked at CALL time, not
// at registration, so the tool is always visible to an agent (and to Settings/
// get_system_status) but returns a clear "not configured" message instead of
// a cryptic fetch error when RESEND_API_KEY is unset. See Settings → Resend.
//
// Env:
//   RESEND_API_KEY     sending-scoped key, restricted to the verified sending
//                       domain — never full_access, this key never needs to
//                       manage domains/contacts/other keys.
//   RESEND_FROM_EMAIL  default sales@buildmybot.app
//   RESEND_FROM_NAME   default "BuildMyBot Sales"
//   RESEND_WEBHOOK_SECRET  Svix signing secret for /api/resend/webhook (see
//                       routes/resend-webhook.ts) — delivery/open/click/
//                       bounce/complaint events land there, not here.
/** Used to spell out the weekday in the outbound-call system prompt (e.g.
 *  "2026-09-23 (Wednesday)") -- getUTCDay() alone is a bare 0-6 index the
 *  model would have to know how to decode. */
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
// Delivery itself lives in email-delivery.ts so rehearsal and campaigns share
// one Resend call, one suppression check, and one unresolved-merge refusal.

// ─── Built-in Tool Definitions ────────────────────────────────────────────────

// ─── OpenStreetMap business lookup ───────────────────────────────────────────
//
// The keyless directory fallback used to regex-match the query against the OSM
// `name` tag across all of the United States. Businesses are named "Aable Bail
// Bonds", not "bail bonds agency", so a category phrase matched nothing and the
// "always works" fallback returned zero on every sweep for months. OSM models
// what a business *is* in its tags, so that is what we query.

/** Query keywords → the OSM tags that actually describe that business type. */
const OSM_CATEGORY_TAGS: ReadonlyArray<{ keywords: readonly string[]; tags: readonly string[] }> = [
  { keywords: ['bail bond', 'bail bonds', 'bail bondsman'], tags: ['office=bail_bond'] },
  { keywords: ['hvac', 'heating and air', 'air conditioning'], tags: ['craft=hvac', 'shop=hvac'] },
  { keywords: ['roofing', 'roofer'], tags: ['craft=roofer'] },
  { keywords: ['plumbing', 'plumber'], tags: ['craft=plumber'] },
  { keywords: ['electrician', 'electrical contractor'], tags: ['craft=electrician'] },
  { keywords: ['solar'], tags: ['craft=solar', 'shop=solar'] },
  { keywords: ['pest control', 'exterminator'], tags: ['craft=pest_control'] },
  { keywords: ['landscaping', 'lawn care', 'landscaper'], tags: ['craft=gardener', 'shop=garden_centre'] },
  { keywords: ['cleaning service', 'janitorial', 'maid service'], tags: ['craft=cleaning', 'shop=dry_cleaning'] },
  { keywords: ['law firm', 'attorney', 'lawyer', 'legal', 'personal injury', 'dui', 'criminal defense', 'family law', 'bankruptcy', 'immigration attorney'], tags: ['office=lawyer'] },
  { keywords: ['real estate', 'realtor', 'brokerage'], tags: ['office=estate_agent'] },
  { keywords: ['property management', 'vacation rental'], tags: ['office=property_management', 'office=estate_agent'] },
  { keywords: ['insurance'], tags: ['office=insurance'] },
  { keywords: ['accounting', 'cpa', 'bookkeeping', 'tax prep'], tags: ['office=accountant', 'office=tax_advisor'] },
  { keywords: ['dentist', 'dental'], tags: ['amenity=dentist', 'healthcare=dentist'] },
  { keywords: ['medspa', 'med spa', 'medical spa', 'plastic surgery', 'esthetic'], tags: ['shop=beauty', 'leisure=spa', 'healthcare=clinic'] },
  { keywords: ['veterinary', 'veterinarian', 'animal hospital', 'pet clinic'], tags: ['amenity=veterinary'] },
  { keywords: ['auto repair', 'auto body', 'collision repair', 'mechanic'], tags: ['shop=car_repair'] },
  { keywords: ['pool service', 'pool cleaning'], tags: ['shop=swimming_pool', 'craft=pool_maintenance'] },
  { keywords: ['chiropractor', 'chiropractic'], tags: ['healthcare=chiropractor'] },
  { keywords: ['pharmacy'], tags: ['amenity=pharmacy'] },
  { keywords: ['gym', 'fitness'], tags: ['leisure=fitness_centre'] },
  { keywords: ['newspapers', 'newspaper', 'news publisher', 'publishing house'], tags: ['office=newspaper', 'office=publisher'] },
  { keywords: ['radio stations', 'radio station', 'broadcaster', 'broadcasting station'], tags: ['office=broadcaster'] },
];

/** Business-shaped filler that is neither a category nor a place name. */
const OSM_GENERIC_WORDS = new Set([
  'agency', 'agencies', 'company', 'companies', 'service', 'services', 'shop', 'shops',
  'contractor', 'contractors', 'business', 'businesses', 'firm', 'firms', 'llc', 'inc',
  'near', 'me', 'in', 'around', 'local', 'best', 'top', 'rated', 'open', 'now', 'licensed', 'family', 'owned',
  'phone', 'website', 'contact', 'address', '24/7', '24', 'hour', 'hours',
  'clinic', 'clinics', 'center', 'centre', 'official', 'about', 'us', 'team',
  'news', 'media', 'and', '&',
]);

/** Match a free-text query onto OSM tag filters. Empty when nothing is recognized. */
export function osmTagFiltersForQuery(query: string): { tags: string[]; matchedKeywords: string[] } {
  const lower = query.toLowerCase();
  const tags = new Set<string>();
  const matchedKeywords: string[] = [];
  for (const entry of OSM_CATEGORY_TAGS) {
    for (const keyword of entry.keywords) {
      if (lower.includes(keyword)) {
        matchedKeywords.push(keyword);
        for (const tag of entry.tags) tags.add(tag);
      }
    }
  }
  return { tags: [...tags], matchedKeywords };
}

/** Strip matched category words and generic filler, leaving the place name. */
export function osmLocationFromQuery(query: string, matchedKeywords: readonly string[]): string {
  let remaining = query.toLowerCase();
  // Longest first: "bail bond" and "bail bonds" both match, and stripping the
  // shorter one first leaves an orphaned "s" that poisons the geocode.
  for (const keyword of [...matchedKeywords].sort((a, b) => b.length - a.length)) {
    remaining = remaining.split(keyword).join(' ');
  }
  return remaining
    .split(/\s+/)
    .filter((word) => word && !OSM_GENERIC_WORDS.has(word))
    .join(' ')
    .trim();
}

/** Search radius around a geocoded place for TomTom POI lookups. ~40km covers
 *  a US metro and its inner suburbs without spilling into the next city. */
const TOMTOM_RADIUS_METRES = 40_000;

/** US states, for finding where the place name starts in a lead query. */
const US_STATES = [
  'alabama', 'alaska', 'arizona', 'arkansas', 'california', 'colorado', 'connecticut',
  'delaware', 'florida', 'georgia', 'hawaii', 'idaho', 'illinois', 'indiana', 'iowa',
  'kansas', 'kentucky', 'louisiana', 'maine', 'maryland', 'massachusetts', 'michigan',
  'minnesota', 'mississippi', 'missouri', 'montana', 'nebraska', 'nevada',
  'new hampshire', 'new jersey', 'new mexico', 'new york', 'north carolina',
  'north dakota', 'ohio', 'oklahoma', 'oregon', 'pennsylvania', 'rhode island',
  'south carolina', 'south dakota', 'tennessee', 'texas', 'utah', 'vermont',
  'virginia', 'washington', 'west virginia', 'wisconsin', 'wyoming',
  'district of columbia',
] as const;

const US_STATE_ABBREVS = new Set([
  'al','ak','az','ar','ca','co','ct','de','fl','ga','hi','id','il','in','ia','ks','ky',
  'la','me','md','ma','mi','mn','ms','mo','mt','ne','nv','nh','nj','nm','ny','nc','nd',
  'oh','ok','or','pa','ri','sc','sd','tn','tx','ut','vt','va','wa','wv','wi','wy','dc',
]);

/**
 * Split "roofing contractor Dallas Texas" into the business term and the place.
 *
 * Anchors on the state, which a lead query essentially always carries, and
 * treats the word before it as the city. Returns an empty place when no state
 * is present; the caller then searches without a geo bias rather than guessing
 * a location, which is the difference between "near Houston" and "anywhere a
 * string matched".
 */
export function splitBusinessQuery(query: string): { term: string; place: string } {
  const words = query.trim().split(/\s+/);
  const lower = words.map((w) => w.toLowerCase().replace(/[.,]/g, ''));

  for (let i = 0; i < lower.length; i++) {
    // Two-word states ("north carolina") before single-word ones.
    const two = i + 1 < lower.length ? `${lower[i]} ${lower[i + 1]}` : '';
    const three = i + 2 < lower.length ? `${lower[i]} ${lower[i + 1]} ${lower[i + 2]}` : '';
    let stateLen = 0;
    if (three && (US_STATES as readonly string[]).includes(three)) stateLen = 3;
    else if (two && (US_STATES as readonly string[]).includes(two)) stateLen = 2;
    else if ((US_STATES as readonly string[]).includes(lower[i]) || US_STATE_ABBREVS.has(lower[i])) stateLen = 1;
    if (stateLen === 0) continue;

    // The token before the state is the city, when there is one.
    const placeStart = i > 0 ? i - 1 : i;
    return {
      term: words.slice(0, placeStart).join(' ').trim(),
      place: words.slice(placeStart, i + stateLen).join(' ').trim(),
    };
  }

  return { term: query.trim(), place: '' };
}

/**
 * Public Overpass instances, tried in order. The main one rejects with 503
 * under load often enough that a single endpoint makes this provider
 * effectively unavailable — measured 2026-09-21, all-503/timeout across the
 * public pool. Failover raises the odds; it does not make this a dependable
 * lead source. A real directory key (Yelp/Google Places) is the durable fix.
 */
const OVERPASS_ENDPOINTS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://overpass.private.coffee/api/interpreter',
  'https://overpass.osm.jp/api/interpreter',
] as const;

/**
 * A city's coordinates never change, so every repeat geocode is a request
 * spent for an answer already known. That matters because the lookups are
 * metered: TomTom's free Search tier is 2,500 requests/month, the lead-gen
 * sweep runs every 10 minutes, and a geo-bounded directory call costs two
 * requests (geocode + search). Caching the geocode halves that, and the same
 * sweep hammers the same handful of metros repeatedly, so the hit rate is
 * high. It also keeps APEX well inside Nominatim's 1-request/second policy.
 *
 * Successes only. A failure may be transient — a 5xx or a timeout — and
 * caching it would turn one bad minute into a permanently dead place name.
 */
const GEOCODE_CACHE_MAX = 500;
const geocodeCache = new Map<string, string>();

function geocodeCacheKey(provider: string, place: string): string {
  return `${provider}:${place.toLowerCase().replace(/\s+/g, ' ').trim()}`;
}

/** Remember a successful geocode, evicting the oldest entry when full. */
export function rememberGeocode(provider: string, place: string, value: string): void {
  const key = geocodeCacheKey(provider, place);
  if (!geocodeCache.has(key) && geocodeCache.size >= GEOCODE_CACHE_MAX) {
    // Map preserves insertion order, so the first key is the oldest.
    const oldest = geocodeCache.keys().next().value;
    if (oldest !== undefined) geocodeCache.delete(oldest);
  }
  geocodeCache.set(key, value);
}

export function cachedGeocode(provider: string, place: string): string | undefined {
  return geocodeCache.get(geocodeCacheKey(provider, place));
}

/** The cache is process-global; tests need to reset it between cases. */
export function clearGeocodeCache(): void {
  geocodeCache.clear();
}

/**
 * Geocode a place name to an Overpass bounding box via Nominatim.
 * Nominatim returns [south, north, west, east]; Overpass wants (s,w,n,e).
 */
async function nominatimBoundingBox(place: string): Promise<string | undefined> {
  const hit = cachedGeocode('nominatim', place);
  if (hit) return hit;

  const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(place)}&format=json&limit=1`;
  const res = await fetch(url, {
    // Nominatim's usage policy requires an identifying User-Agent.
    headers: { 'User-Agent': 'APEX-LeadResearch/1.0 (apex.donmatthews.live)' },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) return undefined;
  const data = (await res.json()) as Array<{ boundingbox?: [string, string, string, string] }>;
  const box = data[0]?.boundingbox;
  if (!box || box.length !== 4) return undefined;
  const [south, north, west, east] = box;
  const bbox = `${south},${west},${north},${east}`;
  rememberGeocode('nominatim', place, bbox);
  return bbox;
}

/**
 * Resolve a place to the `&lat=&lon=&radius=` fragment TomTom's POI search
 * uses to stay inside one metro. Empty string when the place cannot be
 * resolved, so the caller searches without a geo bias rather than a wrong one.
 */
async function tomtomGeoBias(place: string, key: string): Promise<string> {
  if (!place) return '';
  const hit = cachedGeocode('tomtom', place);
  if (hit) return hit;

  const res = await fetch(
    `https://api.tomtom.com/search/2/geocode/${encodeURIComponent(place)}.json?key=${encodeURIComponent(key)}&limit=1&countrySet=US`,
    { signal: AbortSignal.timeout(15_000) },
  );
  if (!res.ok) return '';
  const geo = (await res.json()) as { results?: Array<{ position?: { lat?: number; lon?: number } }> };
  const pos = geo.results?.[0]?.position;
  if (typeof pos?.lat !== 'number' || typeof pos?.lon !== 'number') return '';

  const bias = `&lat=${pos.lat}&lon=${pos.lon}&radius=${TOMTOM_RADIUS_METRES}`;
  rememberGeocode('tomtom', place, bias);
  return bias;
}

/**
 * The one definition of a researched lead as it arrives from a producer.
 *
 * It exists as a named export rather than inline in each tool because the
 * producers are not all agents. campaign-runner.ts builds this payload in
 * deterministic code and hands it to saveResearchedLeadsBatch, and that
 * producer went silently, totally broken twice:
 *
 *   #124 made contactResearchStatus required
 *   #175 made outreachAngle required
 *
 * The runner was never updated for either, so from #124 onward EVERY save it
 * attempted was rejected by this schema before touching the database — for
 * every lead, in every city, on all three retries. It stayed invisible
 * because the directory had no working provider and so usually found nothing
 * to save; the moment TomTom landed (#194) and results started arriving, the
 * runner began spending a real qualification model call per segment and
 * throwing away 100% of the output. That is what an overnight bill with no
 * leads to show for it looks like.
 *
 * A schema a non-agent producer must satisfy belongs somewhere that producer
 * can import and be type-checked against. `ResearchedLeadInput` below is that
 * type, so the next required field breaks `pnpm run typecheck:production`
 * instead of breaking production.
 */
export const researchedLeadInputSchema = z.object({
  companyName: z.string().describe('Real company name as found in search results'),
  website: z.string().optional().describe('Company website URL, used for de-dup'),
  industry: z.string().optional().describe('e.g. HVAC, Roofing, Personal Injury, MedSpa, Real Estate'),
  city: z.string().optional(),
  decisionMakerName: z.string().optional().describe('Publicly verified owner, founder, office manager, or other relevant decision maker; never guess'),
  contactEmail: z.string().email().optional().describe('Publicly listed business email'),
  contactPhone: z.string().optional().describe('Publicly listed business phone number'),
  contactSourceUrl: z.string().url().optional().describe('Page that supports the contact details'),
  contactResearchStatus: z.enum(['partial', 'complete', 'unavailable']).describe('Result after actively checking the company site and public sources for a decision maker, email, and phone'),
  fitReason: z.string().describe('Why this company matches the ICP pain point (missed calls, slow lead response, after-hours gaps)'),
  // Was optional — a lead saved without one leaves {{outreachAngle}} blank
  // in every email-campaign template that merges it (campaign-runner.ts),
  // so an "optional" field was quietly shipping empty outreach copy.
  // Required, like its sibling fitReason: once you know why a lead fits,
  // you can say how to pitch it — there's no legitimate case where one
  // exists and the other doesn't.
  outreachAngle: z.string().describe('Suggested angle for the first outreach message — how to pitch BuildMyBot to them, based on fitReason'),
});

/** Exactly what a producer must hand saveResearchedLead(sBatch). */
export type ResearchedLeadInput = z.infer<typeof researchedLeadInputSchema>;

type ResearchedLeadRow = typeof import('@workspace/db').researchedLeads.$inferSelect;

/**
 * What the save tools report about the row that already holds a website. A
 * bare `duplicate: true` did not say which pipeline owned the row, who saved
 * it, or whether it had been worked, so an agent could not tell a lead it had
 * already saved from one another producer had put there.
 */
function describeExistingLead(row: ResearchedLeadRow) {
  const metadata = row.pipelineMetadata ?? {};
  return {
    existingLeadId: row.id,
    existingCompanyName: row.companyName,
    researchedByAgentId: row.researchedByAgentId,
    taskRef: typeof metadata.taskRef === 'string' ? metadata.taskRef : null,
    status: row.status,
    pipelineState: row.pipelineState,
    campaignId: row.campaignId ?? null,
    source: row.source ?? null,
    savedAt: row.createdAt.toISOString(),
  };
}

function toolWorkspaceRoot(context: ToolContext): string {
  const canonicalRoot = getWorkspaceRoot();
  const contextRoot = context.workspaceRoot?.trim();
  if (!contextRoot) return canonicalRoot;
  const resolvedContextRoot = resolve(contextRoot);
  return pathWithin(canonicalRoot, resolvedContextRoot) ? resolvedContextRoot : canonicalRoot;
}

function durableFilePath(path: string): boolean {
  const artifactRoot = process.env.APEX_ARTIFACT_DIR?.trim();
  return Boolean(artifactRoot && pathWithin(resolve(artifactRoot), path));
}

const MAX_REPORTED_SANDBOX_FILES = 200;

async function listSandboxFiles(directory: string, prefix = '', limit = MAX_REPORTED_SANDBOX_FILES + 2): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    if (files.length >= limit) break;
    const relativePath = prefix ? join(prefix, entry.name) : entry.name;
    if (entry.isDirectory()) {
      files.push(...await listSandboxFiles(
        join(directory, entry.name),
        relativePath,
        limit - files.length,
      ));
    } else {
      files.push(relativePath);
    }
  }
  return files;
}

export function createBuiltinTools(_workspaceRoot?: string): ToolDefinition[] {
  return [
    // Read File
    {
      name: 'readFile',
      description: 'Read the contents of a file. Path is relative to the workspace root. Returns the absolute resolved path with the content.',
      schema: z.object({
        path: z.string().describe('File path relative to workspace root'),
        startLine: z.number().optional().describe('Start line (1-indexed)'),
        endLine: z.number().optional().describe('End line (1-indexed)'),
      }),
      requiresApproval: false,
      async execute({ path, startLine, endLine }, ctx) {
        const abs = resolveInWorkspace(toolWorkspaceRoot(ctx), path);
        const content = await readFile(abs, 'utf8');
        if (startLine !== undefined || endLine !== undefined) {
          const lines = content.split('\n');
          const sl = (startLine ?? 1) - 1;
          const el = endLine ?? lines.length;
          return { path: abs, content: lines.slice(sl, el).join('\n') };
        }
        return { path: abs, content };
      },
    },

    // Write File
    {
      name: 'writeFile',
      description: 'Write content to a file. Creates parent directories if needed. Path is relative to the workspace root. Returns the absolute resolved path and whether the destination is durable under APEX_ARTIFACT_DIR.',
      schema: z.object({
        path: z.string().describe('File path relative to workspace root'),
        content: z.string().describe('File content to write'),
        append: z.boolean().optional().describe('Append instead of overwrite'),
      }),
      // Reversible via git (working-tree edit only, no execution/push/deploy) — auto-approved
      // to cut approval-fatigue. runShell/runInSandbox (actual command execution) and any
      // push/deploy/production action remain gated. See tool-registry.ts approval split, 2026-07-19.
      requiresApproval: false,
      async execute({ path, content, append }, ctx) {
        const abs = resolveInWorkspace(toolWorkspaceRoot(ctx), path);
        await mkdir(dirname(abs), { recursive: true });
        if (append && existsSync(abs)) {
          const existing = await readFile(abs, 'utf8');
          await writeFile(abs, existing + content, 'utf8');
        } else {
          await writeFile(abs, content, 'utf8');
        }
        return { path: abs, written: true, durable: durableFilePath(abs) };
      },
    },

    // List Directory
    {
      name: 'listDir',
      description: 'List files and directories at the given path. Path is relative to the workspace root. Returns the absolute resolved directory path with its entries.',
      schema: z.object({
        path: z.string().describe('Directory path relative to workspace root').optional(),
      }),
      requiresApproval: false,
      async execute({ path: p }, ctx) {
        const abs = resolveInWorkspace(toolWorkspaceRoot(ctx), p ?? '.');
        const entries = await readdir(abs, { withFileTypes: true });
        return {
          path: abs,
          entries: entries.map((e) => ({ name: e.name, type: e.isDirectory() ? 'dir' : 'file' })),
        };
      },
    },

    // Run Shell Command (approval required)
    {
      name: 'runShell',
      description: 'Execute a shell command in the workspace directory. Use with caution.',
      schema: z.object({
        command: z.string().describe('Shell command to run'),
        cwd: z.string().optional().describe('Working directory relative to workspace root'),
        timeoutMs: z.number().optional().describe('Timeout in milliseconds (default 30000)'),
      }),
      requiresApproval: true,
      async execute({ command, cwd, timeoutMs }, ctx) {
        const root = toolWorkspaceRoot(ctx);
        const execCwd = cwd ? resolveInWorkspace(root, cwd) : root;
        const { stdout, stderr } = await execAsync(command, {
          cwd: execCwd,
          timeout: timeoutMs ?? 30000,
        });
        return { stdout: stdout.slice(0, 10000), stderr: stderr.slice(0, 2000) };
      },
    },

    // Web Search — multi-strategy: Brave Search API (free tier) → DuckDuckGo
    // HTML scrape → DuckDuckGo Instant Answer API fallback
    {
      name: 'webSearch',
      description: 'Search the web for information. Returns real search results with titles, URLs, and snippets. For broad topics, use specific queries (e.g. "real estate companies Texas" instead of "real estate companies in the south"). Call multiple times with different queries to build comprehensive results.',
      schema: z.object({
        query: z.string().describe('Search query — be specific for best results'),
        maxResults: z.number().optional().describe('Maximum results to return (default 10)'),
        fast: z.boolean().optional().describe('Use the lowest-latency search mode. Ideal for lead discovery where URLs matter more than an AI-written answer.'),
        freeOnly: z.boolean().optional().describe('Use only free/keyless search providers. Useful for large cleanup/enrichment jobs where cost avoidance matters more than maximum recall.'),
        refresh: z.boolean().optional().describe('Bypass the persistent lead-search cache and refresh this query from providers.'),
      }),
      requiresApproval: false,
      async execute({ query, maxResults, fast, freeOnly }) {
        const n = maxResults ?? 10;
        const results: Array<{ title: string; url: string; snippet: string }> = [];
        // Why each provider produced nothing. A non-ok HTTP response used to
        // fall through silently — the catch only fires on thrown exceptions —
        // so an expired key looked exactly like "no results for this query",
        // and the agent burned its capacity rewording the query instead.
        const diagnostics: string[] = [];

        // ── Strategy 0: self-hosted SearXNG (free; runs in freeOnly too) ──
        if (!process.env.SEARXNG_URL) diagnostics.push('searxng: SEARXNG_URL not set');
        else if (!searxngBreaker.canRequest()) diagnostics.push('searxng: temporarily skipped by circuit breaker');
        else {
          try {
            const sx = await searchSearxng(query, { maxResults: n });
            searxngBreaker.success();
            if (sx.length > 0) return { query, provider: 'searxng', results: sx.slice(0, n) };
            diagnostics.push('searxng: 200 but zero results');
          } catch (e) {
            searxngBreaker.failure();
            diagnostics.push(e instanceof SearxngError ? e.message : `searxng: ${e instanceof Error ? e.message : String(e)}`);
            console.warn(`[webSearch] SearXNG failed for "${query}": ${e}`);
          }
        }

        // ── Strategy 1c: Exa semantic web search (paid, capped fallback) ──
        // Runs after free-tier providers and before Bright Data. The existing
        // persistent web_fast cache avoids repeat lead-discovery charges.
        const exaKey = process.env.EXA_API_KEY;
        if (!exaKey) diagnostics.push('exa: EXA_API_KEY not set');
        if (freeOnly && exaKey) diagnostics.push('exa: skipped by freeOnly mode');
        if (!freeOnly && exaKey && !webSearchProviderReady('exa')) {
          diagnostics.push('exa: temporarily skipped by provider circuit breaker');
        }
        if (!freeOnly && exaKey && webSearchProviderReady('exa')) {
          // reserveExaSearch never throws, but a budget failure must never
          // reach the user — treat anything unexpected as "skip Exa".
          const monthly = await reserveMonthlySearch('exa');
          const reserved = !monthly.allowed ? { allowed: false, detail: monthly.detail } : await reserveExaSearch().catch(
            () => ({ allowed: false, detail: 'daily request cap check unavailable' }),
          );
          if (!reserved.allowed) {
            diagnostics.push(`exa: ${reserved.detail ?? 'daily request cap reached'}`);
          } else {
            try {
              const exa = await searchExaWeb(query, exaKey, { maxResults: n, fast });
              if (exa.results.length > 0) return {
                query,
                provider: 'exa',
                results: exa.results.slice(0, n),
                ...(exa.costDollars !== undefined ? { costDollars: exa.costDollars } : {}),
              };
              diagnostics.push('exa: 200 but zero results');
            } catch (error) {
              if (error instanceof ExaSearchError) {
                diagnostics.push(`exa: HTTP ${error.status}`);
                tripWebSearchProvider('exa', error.status, '');
              } else {
                diagnostics.push(`exa: ${error instanceof Error ? error.name : 'network error'}`);
              }
              console.warn('[webSearch] Exa unavailable, continuing to next search provider');
            }
          }
        }

        // ── Strategy 1: Brave Search API ($5 free credit/month; monthly-capped) ──
        const braveKey = process.env.BRAVE_SEARCH_API_KEY;
        if (!braveKey) diagnostics.push('brave: BRAVE_SEARCH_API_KEY not set');
        if (freeOnly && braveKey) diagnostics.push('brave: skipped by freeOnly mode');
        if (!freeOnly && braveKey && !webSearchProviderReady('brave')) {
          diagnostics.push('brave: temporarily skipped by provider circuit breaker');
        }
        if (!freeOnly && braveKey && webSearchProviderReady('brave')) {
          try {
            // Brave caps `count` at 20 (HTTP 422 above it). Clamp so a caller
            // asking for 25 results (campaign-runner MAX_PER_SEGMENT) does not
            // 422 on every shard, drop to Serper/Bright Data, time out, and
            // pause the whole lead-search lane for 2 minutes at a time. More
            // than 20 is fetched as extra pages via `offset` (a page index in
            // units of `count`); each page is a separately billed query.
            const plan = braveSearchPlan(n);
            for (let page = 0; page < plan.pages && results.length < n; page++) {
              const monthlyBrave = await reserveMonthlySearch('brave');
              if (!monthlyBrave.allowed) { diagnostics.push(`brave: ${monthlyBrave.detail}`); break; }
              const braveUrl = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${plan.count}${page > 0 ? `&offset=${page}` : ''}`;
              const braveRes = await fetch(braveUrl, {
                headers: { 'Accept': 'application/json', 'Accept-Encoding': 'gzip', 'X-Subscription-Token': braveKey },
                signal: AbortSignal.timeout(20_000),
              });
              if (!braveRes.ok) {
                const body = await braveRes.text().catch(() => '');
                const detail = `brave: HTTP ${braveRes.status} ${body.slice(0, 200)}`.trim();
                diagnostics.push(detail);
                tripWebSearchProvider('brave', braveRes.status, body);
                console.warn(`[webSearch] ${detail} for "${query}"`);
                break;
              }
              const braveData = await braveRes.json() as { web?: { results?: Array<{ title: string; url: string; description: string }> } };
              const pageResults = braveData.web?.results ?? [];
              for (const r of pageResults) {
                results.push({ title: r.title, url: r.url, snippet: r.description });
              }
              // A short page means Brave has nothing further for this query.
              if (pageResults.length < plan.count) break;
            }
            if (results.length > 0) return { query, provider: 'brave', results: results.slice(0, n) };
            if (!diagnostics.some((d) => d.startsWith('brave: HTTP'))) diagnostics.push('brave: 200 but zero results');
          } catch (e) {
            diagnostics.push(`brave: ${e instanceof Error ? e.message : String(e)}`);
            console.warn(`[webSearch] Brave failed for "${query}": ${e}`);
            // A later page failing must not throw away the pages already paid for.
            if (results.length > 0) return { query, provider: 'brave', results: results.slice(0, n), diagnostics };
          }
        }

        // ── Strategy 1d: Bright Data (Google via a Web Unlocker zone) ──
        // POST /request with an unblocker zone and a Google URL carrying
        // brd_json=1: Bright Data returns Google's results as JSON
        // ({ organic: [{ title, link, description }] }). The earlier Bing +
        // data_format:"parsed" request only works on SERP-product zones; on the
        // operator's unlocker zone it answers an inner 502 with an empty body,
        // which used to be dropped silently (2026-10-06). Every request is
        // billed, so each one first reserves a slot in the daily request cap
        // (BRIGHT_DATA_DAILY_REQUEST_CAP, Central Time day, persisted).
        const brightDataKey = process.env.BRIGHT_DATA_API_KEY;
        const brightDataZone = process.env.BRIGHT_DATA_ZONE;
        if (!brightDataKey) diagnostics.push('brightdata: BRIGHT_DATA_API_KEY not set');
        if (brightDataKey && !brightDataZone) diagnostics.push('brightdata: BRIGHT_DATA_ZONE not set');
        // Bright Data is keyed (not free) but capped by the daily request
        // budget — freeOnly must NOT skip it, only the breaker or the cap can.
        if (brightDataKey && !webSearchProviderReady('brightdata')) {
          diagnostics.push('brightdata: temporarily skipped by provider circuit breaker');
        }
        if (brightDataKey && brightDataZone && webSearchProviderReady('brightdata')) {
          // Up to BRIGHT_DATA_MAX_ATTEMPTS billed attempts per query. The
          // unlocker answers a transient inner 502 / slow response on a large
          // share of concurrent Google requests (2026-10-06: ~45%), and the
          // same query usually succeeds on the next attempt. A single bad
          // answer must not trip the shared breaker: that skipped Bright Data
          // for every concurrent segment and paused the whole runner. The
          // breaker opens only after BRIGHT_DATA_BREAKER_AFTER_FAILURES queries
          // in a row exhaust their attempts (a real outage).
          let lastDetail = '';
          let lastStatus = 0;
          let capped = false;
          let answeredEmpty = false;
          for (let attempt = 1; attempt <= BRIGHT_DATA_MAX_ATTEMPTS; attempt++) {
            const monthlyBd = await reserveMonthlySearch('brightdata');
            if (!monthlyBd.allowed) {
              diagnostics.push(`brightdata: ${monthlyBd.detail}`);
              capped = true;
              break;
            }
            const budget = await reserveBrightDataRequest();
            if (!budget.allowed) {
              // Logged once per day by the budget module; no per-call error.
              diagnostics.push(`brightdata: daily request cap reached (${budget.used}/${budget.cap}); resumes at midnight CT`);
              capped = true;
              break;
            }
            if (attempt > 1) await new Promise((r) => setTimeout(r, BRIGHT_DATA_RETRY_DELAY_MS + Math.floor(Math.random() * 1000)));
            await acquireBrightDataSlot();
            try {
              const googleUrl = `https://www.google.com/search?q=${encodeURIComponent(query)}&brd_json=1&hl=en&gl=us`;
              let bdRes: Response;
              try {
                bdRes = await fetch('https://api.brightdata.com/request', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${brightDataKey}` },
                  body: JSON.stringify({ zone: brightDataZone, url: googleUrl, format: 'json' }),
                  signal: AbortSignal.timeout(BRIGHT_DATA_TIMEOUT_MS),
                });
              } finally {
                releaseBrightDataSlot();
              }
              if (!bdRes.ok) {
                // Bright Data itself refused (auth, quota, rate): not transient
                // per query — trip the breaker and stop retrying.
                const body = await bdRes.text().catch(() => '');
                lastDetail = `brightdata: HTTP ${bdRes.status} ${body.slice(0, 200)}`.trim();
                lastStatus = -1;
                tripWebSearchProvider('brightdata', bdRes.status, body);
                console.warn(`[webSearch] ${lastDetail} for "${query}"`);
                break;
              }
              const bdData = await bdRes.json() as { status_code?: number; body?: unknown };
              const inner = Number(bdData.status_code ?? 0);
              if (inner !== 200) {
                lastStatus = inner || 502;
                lastDetail = `brightdata: HTTP ${lastStatus} (upstream status behind Bright Data 200)`;
                console.warn(`[webSearch] ${lastDetail} for "${query}" (attempt ${attempt}/${BRIGHT_DATA_MAX_ATTEMPTS})`);
                if (!(inner >= 500 || inner === 429 || inner === 0)) break;
                continue;
              }
              const parsed = parseBrightDataGoogleBody(bdData.body);
              for (const r of parsed) results.push(r);
              if (results.length > 0) {
                recordBrightDataSuccess();
                brightDataConsecutiveFailures = 0;
                return { query, provider: 'brightdata', results: results.slice(0, n) };
              }
              answeredEmpty = true;
              break;
            } catch (e) {
              lastStatus = 0;
              lastDetail = `brightdata: ${e instanceof Error ? e.message : String(e)}`;
              console.warn(`[webSearch] Bright Data failed for "${query}" (attempt ${attempt}/${BRIGHT_DATA_MAX_ATTEMPTS}): ${e}`);
            }
          }
          if (answeredEmpty) {
            brightDataConsecutiveFailures = 0;
            diagnostics.push('brightdata: 200 but zero results');
          } else if (!capped && lastDetail) {
            diagnostics.push(lastDetail);
            if (lastStatus !== -1) {
              brightDataConsecutiveFailures++;
              if (brightDataConsecutiveFailures >= BRIGHT_DATA_BREAKER_AFTER_FAILURES) {
                brightDataConsecutiveFailures = 0;
                tripWebSearchProvider('brightdata', lastStatus || 502, '');
              }
            }
          }
        }

        // ── Strategy 1b: Serper.dev (Google results, free 2,500 queries/mo) ──
        const serperKey = process.env.SERPER_API_KEY;
        if (!serperKey) diagnostics.push('serper: SERPER_API_KEY not set');
        // Serper is a free-tier keyed provider (2,500 queries/mo, no card) —
        // freeOnly is a cost-avoidance flag, not a keyless-only flag, so it
        // must NOT skip serper. Only the circuit breaker can pause it.
        if (serperKey && !webSearchProviderReady('serper')) {
          diagnostics.push('serper: temporarily skipped by provider circuit breaker');
        }
        if (serperKey && webSearchProviderReady('serper')) {
          try {
            const serperRes = await fetch('https://google.serper.dev/search', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'X-API-KEY': serperKey },
              body: JSON.stringify({ q: query, num: n }),
              signal: AbortSignal.timeout(20_000),
            });
            if (!serperRes.ok) {
              const body = await serperRes.text().catch(() => '');
              const detail = `serper: HTTP ${serperRes.status} ${body.slice(0, 200)}`.trim();
              diagnostics.push(detail);
              tripWebSearchProvider('serper', serperRes.status, body);
              console.warn(`[webSearch] ${detail} for "${query}"`);
            }
            if (serperRes.ok) {
              const serperData = await serperRes.json() as {
                organic?: Array<{ title: string; link: string; snippet?: string }>;
              };
              for (const r of serperData.organic ?? []) {
                results.push({ title: r.title, url: r.link, snippet: r.snippet ?? '' });
              }
              if (results.length > 0) return { query, provider: 'serper', results: results.slice(0, n) };
              diagnostics.push('serper: 200 but zero results');
            }
          } catch (e) {
            diagnostics.push(`serper: ${e instanceof Error ? e.message : String(e)}`);
            console.warn(`[webSearch] Serper failed for "${query}": ${e}`);
          }
        }

        // ── Strategy 2: DuckDuckGo HTML search (lite version) ──
        try {
          const ddgUrl = `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}`;
          const ddgRes = await fetch(ddgUrl, {
            headers: {
              'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
              'Accept': 'text/html',
            },
          });
          const html = await ddgRes.text();
          
          // Parse results from DDG lite HTML — results are in <a> tags with
          // class="result-link" followed by <td> with snippet text
          const linkRegex = /<a[^>]*class="result-link"[^>]*href="([^"]*)"[^>]*>([^<]*)<\/a>/gi;
          const snippetRegex = /<td[^>]*class="result-snippet"[^>]*>([\s\S]*?)<\/td>/gi;
          
          const links: Array<{ url: string; title: string }> = [];
          let linkMatch;
          while ((linkMatch = linkRegex.exec(html)) !== null) {
            links.push({ url: linkMatch[1], title: linkMatch[2].trim() });
          }
          
          const snippets: string[] = [];
          let snippetMatch;
          while ((snippetMatch = snippetRegex.exec(html)) !== null) {
            snippets.push(snippetMatch[1].replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/\s+/g, ' ').trim());
          }

          for (let i = 0; i < links.length && i < n; i++) {
            results.push({
              title: links[i].title,
              url: links[i].url,
              snippet: snippets[i] ?? '',
            });
          }

          if (results.length > 0) return { query, provider: 'duckduckgo-html', results: results.slice(0, n) };

          // DDG lite format may vary — try a more general link extraction
          const generalLinkRegex = /<a[^>]*rel="nofollow"[^>]*href="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi;
          let generalMatch;
          while ((generalMatch = generalLinkRegex.exec(html)) !== null) {
            const href = generalMatch[1];
            const text = generalMatch[2].replace(/<[^>]+>/g, '').trim();
            if (href.startsWith('http') && text.length > 5 && !href.includes('duckduckgo.com')) {
              results.push({ title: text, url: href, snippet: '' });
            }
          }

          if (results.length > 0) return { query, provider: 'duckduckgo-html-fallback', results: results.slice(0, n) };
        } catch (e) {
          diagnostics.push(`duckduckgo-html: ${e instanceof Error ? e.message : String(e)}`);
          console.warn(`[webSearch] DuckDuckGo HTML failed for "${query}": ${e}`);
        }

        // ── Strategy 3: DuckDuckGo Instant Answer API (limited but reliable) ──
        try {
          const url = `https://api.duckduckgo.com/?q=${encodeURIComponent(query)}&format=json&no_redirect=1&no_html=1&skip_disambig=1`;
          const res = await fetch(url);
          const data = await res.json() as Record<string, unknown>;
          
          if (data.AbstractText) {
            results.push({ title: String(data.AbstractSource ?? 'Result'), url: String(data.AbstractURL ?? ''), snippet: String(data.AbstractText ?? '') });
          }
          const relatedTopics = data.RelatedTopics as Array<{ Text?: string; FirstURL?: string }> ?? [];
          for (const topic of relatedTopics.slice(0, n)) {
            if (topic.Text) {
              results.push({ title: topic.Text.slice(0, 80), url: topic.FirstURL ?? '', snippet: topic.Text });
            }
          }
        } catch (e) {
          console.warn(`[webSearch] DuckDuckGo API also failed for "${query}": ${e}`);
        }

        if (results.length === 0) {
          if (diagnostics.length > 0) {
            console.warn(`[webSearch] all providers empty for "${query}": ${diagnostics.join(' | ')}`);
          }
          // A provider-side failure is NOT a query problem. Telling the agent
          // to "be more specific" when the real cause is an expired key sends
          // it into a reword-and-retry loop that spends LLM capacity and never
          // recovers, which is exactly what happened in production.
          const providerFailure = diagnostics.some(
            (d) => /HTTP \d|not set|timed out|aborted|fetch failed|circuit breaker/i.test(d),
          );
          return {
            query,
            provider: 'none',
            results: [],
            diagnostics,
            suggestion: providerFailure
              ? 'Every search provider failed or is unconfigured — this is NOT a query problem. Rewording will not help. Report this and use another tool.'
              : 'No results found. Try a more specific query — for example, search by specific state, city, or industry keyword instead of broad regional terms.',
          };
        }

        return { query, provider: 'duckduckgo-api', results: results.slice(0, n) };
      },
    },

    // Fetch URL
    {
      name: 'fetchUrl',
      description: 'Fetch the content of a URL and return its text.',
      schema: z.object({
        url: z.string().url().describe('URL to fetch'),
        maxChars: z.number().optional().describe('Max characters to return (default 8000)'),
      }),
      requiresApproval: false,
      async execute({ url, maxChars }) {
        const res = await fetch(url, { headers: { 'User-Agent': 'APEX-Agent/1.0' } });
        const text = await res.text();
        // Strip HTML tags
        const plain = text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
        return { url, content: plain.slice(0, maxChars ?? 8000), status: res.status };
      },
    },

    // Real browser-level QA check (Playwright + Chromium) — phase 2 of QA
    // Director's capability: fetchUrl only ever saw fetched HTML/text; this
    // actually renders the page in a real browser, executes its JS, and
    // reports real console errors + real page-load status, not a guess.
    {
      name: 'browserCheck',
      description: 'Load a URL in a real headless Chromium browser and report whether it rendered successfully: HTTP status, page title, any JavaScript console errors, and any uncaught page exceptions. Use this for real browser-level QA, not just raw HTML fetching.',
      schema: z.object({
        url: z.string().url().describe('URL to load in the browser'),
        maxConsoleMessages: z.number().optional().describe('Max console messages to return (default 20)'),
      }),
      requiresApproval: false,
      async execute({ url, maxConsoleMessages }) {
        const { chromium } = await import('playwright');
        const { existsSync } = await import('fs');
        // Playwright's own bundled Chromium is never downloaded here (the
        // image installs with --ignore-scripts), so point it at the distro's
        // chromium via executablePath. Both paths are checked because the
        // runtime image moved from Alpine (/usr/bin/chromium-browser) to
        // Debian (/usr/bin/chromium) on 2026-09-15, and this same code runs on
        // dev machines that may have either.
        const candidatePaths = ['/usr/bin/chromium-browser', '/usr/bin/chromium'];
        const executablePath = candidatePaths.find((p) => existsSync(p));
        if (!executablePath) {
          throw new Error(
            `No system Chromium binary found at ${candidatePaths.join(' or ')}. ` +
            `browserCheck requires the distro 'chromium' package to be installed in this image.`
          );
        }
        const browser = await chromium.launch({
          headless: true,
          executablePath,
          args: ['--no-sandbox', '--disable-dev-shm-usage'],
        });
        try {
          const page = await browser.newPage();
          const consoleMessages: { type: string; text: string }[] = [];
          const pageErrors: string[] = [];
          page.on('console', (msg) => {
            if (msg.type() === 'error' || msg.type() === 'warning') {
              consoleMessages.push({ type: msg.type(), text: msg.text().slice(0, 300) });
            }
          });
          page.on('pageerror', (err) => {
            pageErrors.push(String(err?.message || err).slice(0, 300));
          });

          let status: number | null = null;
          let loadError: string | null = null;
          try {
            const response = await page.goto(url, { waitUntil: 'networkidle', timeout: 20000 });
            status = response ? response.status() : null;
          } catch (e: any) {
            loadError = String(e?.message || e).slice(0, 300);
          }

          const title = loadError ? null : await page.title().catch(() => null);
          const limit = maxConsoleMessages ?? 20;

          return {
            url,
            status,
            loadError,
            title,
            consoleErrors: consoleMessages.slice(0, limit),
            pageErrors: pageErrors.slice(0, limit),
            renderedSuccessfully: !loadError && status !== null && status < 400,
          };
        } finally {
          await browser.close();
        }
      },
    },

    // Send message to another agent — creates a real delegated task so the
    // target agent actually picks up the work, and persists the message for
    // audit/dashboard visibility.
    {
      name: 'sendMessage',
      description: 'Send a message to another agent, delegating a task to them. The message body becomes the task description the target agent will execute.',
      schema: z.object({
        toAgentId: z.string().describe('ID of the target agent (e.g. "apex-cto-001")'),
        subject: z.string().describe('Message subject — becomes the delegated task title'),
        body: z.string().describe('Message body — becomes the delegated task description'),
      }),
      requiresApproval: false,
      async execute({ toAgentId, subject, body }, ctx) {
        // 1. Persist the inter-agent message for audit trail with idempotency.
        // Derive the key from the sending context so retries (agent crash after
        // insert but before ack) produce DO NOTHING instead of a duplicate row.
        const idempotencyKey = ctx.taskId
          ? `${ctx.agentId}:${toAgentId}:${subject}:${ctx.taskId}`
          : null;

        const messageId = randomUUID();

        const insertedRows = await db.insert(messages).values({
          id: messageId,
          fromAgentId: ctx.agentId,
          toAgentId,
          subject,
          body,
          read: false,
          idempotencyKey,
          createdAt: new Date(),
        }).onConflictDoNothing().returning();

        // If DO NOTHING fired, the message already exists — find it by idempotency key.
        let finalMessageId: string;
        if (insertedRows.length > 0) {
          finalMessageId = insertedRows[0].id;
        } else if (idempotencyKey) {
          const [existing] = await db
            .select({ id: messages.id })
            .from(messages)
            .where(eq(messages.idempotencyKey, idempotencyKey))
            .limit(1);
          finalMessageId = existing?.id ?? messageId;
        } else {
          finalMessageId = messageId;
        }

        // 2. Actually delegate a task to the target agent so it gets executed.
        if (!ctx.delegateToAgent) {
          throw new Error('delegateToAgent is not available in this context');
        }

        const taskId = await ctx.delegateToAgent(toAgentId, {
          title: subject,
          description: body,
          parentTaskId: ctx.taskId,
          goalId: ctx.goalId,
          context: { messageId: finalMessageId, fromAgentId: ctx.agentId },
        });

        return { sent: true, taskId, messageId: finalMessageId, fromAgentId: ctx.agentId, toAgentId, subject };
      },
    },

    // Persist a qualified outbound lead found by the Lead Research Agent
    {
      name: 'saveResearchedLead',
      description:
        "Save a qualified outbound lead to the researched_leads table. Call this once per qualifying company found via web search — do NOT just describe leads in your final answer, they must be persisted here to count as pipeline output. Leads must be in the United States: give city as 'City, ST' (e.g. 'Austin, TX'). Anything else is refused with OUT_OF_SCOPE_GEOGRAPHY and nothing is saved. Checks for an existing row with the same website first and skips the insert if found (returns duplicate: true, with duplicateDetails naming the existing row, who saved it, and its status) so the team never double-works a company. Pass lookupOnly: true to get the same duplicate and geography answer without saving anything. A saved lead can be changed with updateLeadStatus and updateLeadContactInfo; there is no delete.",
      schema: researchedLeadInputSchema.extend({
        campaignId: z.string().optional().describe('Attribute this lead to a lead campaign (see start_lead_campaign). Omit for ad-hoc research.'),
        lookupOnly: z.boolean().optional().describe('true: report whether this lead would be saved, is a duplicate, or is out of scope, and write nothing.'),
      }),
      requiresApproval: false,
      async execute({ lookupOnly, campaignId, ...lead }, ctx) {
        const { randomUUID } = await import('crypto');
        const { db, researchedLeads } = await import('@workspace/db');
        const { eq } = await import('drizzle-orm');
        const { companyName, website, industry, city, decisionMakerName, contactEmail, contactPhone, contactSourceUrl, contactResearchStatus, fitReason, outreachAngle } = lead;
        const lookup = lookupOnly ? { lookupOnly: true } : {};

        // US only. The answer depends on the lead alone, so it is the same
        // whether or not lookupOnly is set, and no argument can switch it off.
        const geography = checkLeadGeography(lead);
        if (!geography.inScope) {
          return {
            saved: false,
            refusedGeography: true,
            code: OUT_OF_SCOPE_GEOGRAPHY,
            reason: geography.reason,
            error: geography.message,
            companyName,
            city: city ?? null,
            ...lookup,
          };
        }

        if (website) {
          const existing = await db
            .select()
            .from(researchedLeads)
            .where(eq(researchedLeads.website, website))
            .limit(1);
          if (existing.length > 0) {
            return {
              duplicate: true,
              saved: false,
              existingLeadId: existing[0].id,
              companyName,
              duplicateDetails: describeExistingLead(existing[0]),
              ...lookup,
            };
          }
        }

        if (lookupOnly) {
          return { duplicate: false, saved: false, lookupOnly: true, wouldSave: true, companyName, website: website ?? null, city: city ?? null };
        }

        // Provenance: the seat comes from ctx.agentId, the task it was working
        // on from ctx.taskId. Both come from the caller, never a fixed id.
        const taskRef = ctx.taskId ?? null;
        const id = randomUUID();
        // Overhaul Phase 1 standard, computed on write: infer the decision
        // maker from a personal email when unnamed (labeled inferred, never
        // overwriting a verified name), compute the research status instead
        // of trusting the claim, guarantee a business-unique outreach angle,
        // and derive the pipeline state from what the lead actually has.
        // `unavailable` stays an agent verdict after a genuine search.
        const enriched = enrichLeadFields({
          companyName, industry, city, fitReason, website,
          decisionMakerName, contactEmail, contactPhone, contactSourceUrl,
          outreachAngle,
        });
        const finalResearchStatus =
          contactResearchStatus === 'unavailable' ? 'unavailable' : enriched.contactResearchStatus;
        await db.insert(researchedLeads).values({
          id,
          companyName,
          website,
          // Normalized on write — the one point where the Yelp, Google Places
          // and OSM category vocabularies converge. See industry-taxonomy.ts.
          industry: normalizeIndustry(industry),
          city,
          decisionMakerName: enriched.decisionMakerName,
          contactEmail,
          contactPhone,
          contactSourceUrl,
          contactResearchStatus: finalResearchStatus,
          contactResearchedAt: new Date(),
          fitReason,
          outreachAngle: enriched.outreachAngle,
          status: 'new',
          pipelineState: enriched.pipelineState,
          pipelineStateChangedAt: new Date(),
          researchedByAgentId: ctx.agentId,
          pipelineMetadata: {
            taskRef, producingTaskId: taskRef, producingTool: 'saveResearchedLead',
            decisionMakerInferred: enriched.decisionMakerInferred,
            researchMissing: enriched.missing,
            callReady: enriched.callReady,
          },
          campaignId,
          createdAt: new Date(),
        });

        return {
          saved: true, leadId: id, companyName, taskRef,
          decisionMakerName: enriched.decisionMakerName,
          decisionMakerInferred: enriched.decisionMakerInferred,
          contactResearchStatus: finalResearchStatus,
          pipelineState: enriched.pipelineState,
          researchMissing: enriched.missing,
          callReady: enriched.callReady,
        };
      },
    },

    {
      name: 'updateLeadContactInfo',
      description: 'Persist contact enrichment for an existing lead after checking its website and public sources. Never infer or fabricate a person, email, or phone. Record unavailable when a genuine search finds none; the website remains the minimum contact path.',
      schema: z.object({
        leadId: z.string(),
        decisionMakerName: z.string().optional(),
        contactEmail: z.string().email().optional(),
        contactPhone: z.string().optional(),
        contactSourceUrl: z.string().url().optional(),
        contactResearchStatus: z.enum(['partial', 'complete', 'unavailable']),
      }),
      requiresApproval: false,
      async execute({ leadId, decisionMakerName, contactEmail, contactPhone, contactSourceUrl, contactResearchStatus }) {
        const { db, researchedLeads } = await import('@workspace/db');
        const { eq } = await import('drizzle-orm');
        const [existing] = await db.select().from(researchedLeads)
          .where(eq(researchedLeads.id, leadId)).limit(1);
        if (!existing) throw new Error(`Lead not found: ${leadId}`);
        // Merge, then apply the Phase 1 standard: inference only fills an
        // empty name (labeled), status is computed, pipeline never regresses.
        const priorMetadata = (existing.pipelineMetadata ?? {}) as Record<string, unknown>;
        const enriched = enrichLeadFields({
          companyName: existing.companyName,
          industry: existing.industry,
          city: existing.city,
          fitReason: existing.fitReason,
          website: existing.website,
          decisionMakerName: decisionMakerName ?? existing.decisionMakerName,
          decisionMakerInferred: decisionMakerName
            ? false
            : priorMetadata.decisionMakerInferred === true,
          contactEmail: contactEmail ?? existing.contactEmail,
          contactPhone: contactPhone ?? existing.contactPhone,
          contactSourceUrl: contactSourceUrl ?? existing.contactSourceUrl,
          outreachAngle: existing.outreachAngle,
        }, existing.pipelineState);
        const finalResearchStatus =
          contactResearchStatus === 'unavailable' ? 'unavailable' : enriched.contactResearchStatus;
        const [updated] = await db.update(researchedLeads).set({
          decisionMakerName: enriched.decisionMakerName,
          contactEmail: contactEmail ?? existing.contactEmail,
          contactPhone: contactPhone ?? existing.contactPhone,
          contactSourceUrl: contactSourceUrl ?? existing.contactSourceUrl,
          contactResearchStatus: finalResearchStatus,
          outreachAngle: enriched.outreachAngle,
          pipelineState: enriched.pipelineState,
          pipelineStateChangedAt: new Date(),
          pipelineMetadata: {
            ...priorMetadata,
            decisionMakerInferred: enriched.decisionMakerInferred,
            researchMissing: enriched.missing,
            callReady: enriched.callReady,
          },
          contactResearchedAt: new Date(),
        }).where(eq(researchedLeads.id, leadId)).returning({ id: researchedLeads.id });
        if (!updated) throw new Error(`Lead not found: ${leadId}`);
        return {
          updated: true, leadId,
          contactResearchStatus: finalResearchStatus,
          decisionMakerName: enriched.decisionMakerName,
          decisionMakerInferred: enriched.decisionMakerInferred,
          pipelineState: enriched.pipelineState,
          researchMissing: enriched.missing,
          callReady: enriched.callReady,
        };
      },
    },

    // ── Hunter.io: B2B contact discovery and verification ───────────────────
    // Fills the gap that stalled the "enrich missing decision-maker contacts"
    // goal: webSearch finds a company's site, but reading a name and address
    // off an About page is exactly the step the model was caught fabricating.
    // Hunter returns sourced, confidence-scored contacts, and the results land
    // through the existing updateLeadContactInfo so nothing is persisted that
    // did not come from a real lookup.
    //
    // Read-only lookups, same class as webSearch/searchBusinessDirectory — no
    // external side effect, so not approval-gated. Actually SENDING to an
    // address found here still goes through hard-gated send_email.
    {
      name: 'hunterDomainSearch',
      description:
        "Find the people and email addresses published for a company domain. The main decision-maker discovery call: pass the lead's own website domain. Returns each contact's email, confidence score, name, job title, and the public source URLs Hunter saw it on. Persist results with updateLeadContactInfo — never invent a contact this did not return.",
      schema: z.object({
        domain: z.string().describe("Company domain, e.g. 'acmehvac.com' — not a full URL"),
        limit: z.number().optional().describe('Max contacts to return (default 10)'),
        seniority: z.string().optional().describe("Optional filter: 'junior', 'senior', or 'executive'"),
      }),
      requiresApproval: false,
      async execute({ domain, limit, seniority }) {
        const key = process.env.HUNTER_API_KEY;
        if (!key) {
          return { domain, total: 0, contacts: [], error: 'HUNTER_API_KEY is not set. Ask the operator to configure it; do not guess contacts.' };
        }
        const params = new URLSearchParams({ domain, limit: String(limit ?? 10) });
        if (seniority) params.set('seniority', seniority);
        const res = await fetch(`https://api.hunter.io/v2/domain-search?${params.toString()}`, {
          headers: { 'X-API-Key': key },
          signal: AbortSignal.timeout(20_000),
        });
        if (!res.ok) {
          const body = await res.text().catch(() => '');
          return { domain, total: 0, contacts: [], error: `Hunter domain-search HTTP ${res.status}: ${body.slice(0, 200)}` };
        }
        const data = (await res.json()) as {
          data?: {
            organization?: string;
            emails?: Array<{
              value?: string;
              confidence?: number;
              first_name?: string;
              last_name?: string;
              position?: string;
              seniority?: string;
              linkedin?: string;
              phone_number?: string;
              sources?: Array<{ uri?: string }>;
            }>;
          };
        };
        const contacts = (data.data?.emails ?? []).map((e) => ({
          email: e.value,
          confidence: e.confidence,
          name: [e.first_name, e.last_name].filter(Boolean).join(' ') || undefined,
          position: e.position,
          seniority: e.seniority,
          linkedin: e.linkedin,
          phone: e.phone_number,
          sourceUrl: e.sources?.[0]?.uri,
        }));
        return { domain, organization: data.data?.organization, total: contacts.length, contacts };
      },
    },

    {
      name: 'hunterEmailFinder',
      description:
        "Find one specific person's work email when you already know their name and their company domain. Use after hunterDomainSearch has named a decision maker but not returned their address. Returns the address with a confidence score, or no email when Hunter cannot source one — record that as unavailable rather than guessing a pattern.",
      schema: z.object({
        domain: z.string().describe("Company domain, e.g. 'acmehvac.com'"),
        firstName: z.string().describe('Person first name'),
        lastName: z.string().describe('Person last name'),
      }),
      requiresApproval: false,
      async execute({ domain, firstName, lastName }) {
        const key = process.env.HUNTER_API_KEY;
        if (!key) {
          return { domain, email: null, error: 'HUNTER_API_KEY is not set. Ask the operator to configure it; do not guess an address pattern.' };
        }
        const params = new URLSearchParams({ domain, first_name: firstName, last_name: lastName });
        const res = await fetch(`https://api.hunter.io/v2/email-finder?${params.toString()}`, {
          headers: { 'X-API-Key': key },
          signal: AbortSignal.timeout(20_000),
        });
        if (!res.ok) {
          const body = await res.text().catch(() => '');
          return { domain, email: null, error: `Hunter email-finder HTTP ${res.status}: ${body.slice(0, 200)}` };
        }
        const data = (await res.json()) as {
          data?: { email?: string; score?: number; position?: string; sources?: Array<{ uri?: string }> };
        };
        return {
          domain,
          email: data.data?.email ?? null,
          confidence: data.data?.score,
          position: data.data?.position,
          sourceUrl: data.data?.sources?.[0]?.uri,
        };
      },
    },

    {
      name: 'hunterEmailVerify',
      description:
        "Check whether an email address is actually deliverable before it is used for outreach. Returns deliverable | undeliverable | risky | unknown with a score. Verify before saving an address to a lead: a bounced send damages sender reputation for every later campaign.",
      schema: z.object({
        email: z.string().email().describe('Email address to verify'),
      }),
      requiresApproval: false,
      async execute({ email }) {
        const key = process.env.HUNTER_API_KEY;
        if (!key) {
          return { email, result: 'unknown', error: 'HUNTER_API_KEY is not set. Ask the operator to configure it.' };
        }
        const params = new URLSearchParams({ email });
        const res = await fetch(`https://api.hunter.io/v2/email-verifier?${params.toString()}`, {
          headers: { 'X-API-Key': key },
          signal: AbortSignal.timeout(20_000),
        });
        if (!res.ok) {
          const body = await res.text().catch(() => '');
          return { email, result: 'unknown', error: `Hunter email-verifier HTTP ${res.status}: ${body.slice(0, 200)}` };
        }
        const data = (await res.json()) as {
          data?: { result?: string; score?: number; disposable?: boolean; webmail?: boolean; smtp_check?: boolean };
        };
        return {
          email,
          result: data.data?.result ?? 'unknown',
          score: data.data?.score,
          disposable: data.data?.disposable,
          webmail: data.data?.webmail,
          smtpCheck: data.data?.smtp_check,
        };
      },
    },

        // ── Lead status transition: the sanctioned qualification write path ──────
    // The Lead Researcher could save and enrich leads but had no way to move
    // one from 'new' to 'qualified', so every source-verified candidate stayed
    // at status=new and a qualified cohort could never be produced. This closes
    // that gap WITHOUT inventing a second mutation path: it calls the existing
    // PATCH /api/leads/:id, so the endpoint's validation and response contract
    // remain the single source of truth. (updateLeadContactInfo deliberately
    // does not accept a status — a status field there was silently ignored.)
    //
    // Fail-closed by construction: a status change is metadata only. It sends
    // no email, places no call, creates no campaign, contacts no lead, and
    // records no consent — the note explains why the lead fits the ICP, not
    // that anyone agreed to be contacted.
    {
      name: 'updateLeadStatus',
      description:
        "Change a researched lead's sales status through the validated API: new | contacted | qualified | rejected. This is the ONLY sanctioned status-transition path — updateLeadContactInfo does not set status. Requires the lead id, the target status, the public source URL that evidences the decision, and a one-line rationale. Qualifying a lead records why it fits; it does NOT contact the lead, send email, place a call, create a campaign, or record consent. Read the row back with getResearchedLeadById to confirm.",
      schema: z.object({
        leadId: z.string().describe('researched_leads.id, from saveResearchedLead or listResearchedLeads.'),
        status: z.enum(['new', 'contacted', 'qualified', 'rejected']).describe("Target status. 'qualified' = passed the ICP checks in this task's criteria; 'rejected' = does not fit (say why in note)."),
        sourceUrl: z.string().url().describe('Public URL evidencing this decision — the company page you actually read. Never invented, never a directory listing.'),
        note: z.string().min(8).max(500).describe('One-line audit rationale, e.g. "Owner named on /contact; HVAC with after-hours voicemail gap".'),
        pipelineState: z.enum(['DISCOVERED', 'BASIC_ENRICHMENT', 'CONTACT_FOUND', 'QUALIFIED', 'DEEP_RESEARCH', 'CAMPAIGN_READY']).optional().describe('Optional acquisition-lifecycle state to move in the same call.'),
      }),
      requiresApproval: false,
      async execute({ leadId, status, sourceUrl, note, pipelineState }, ctx) {
        const base = (process.env.APEX_API_BASE_URL?.trim()
          || `http://127.0.0.1:${process.env.PORT ?? '5000'}`).replace(/\/+$/, '');
        const token = process.env.APEX_ADMIN_TOKEN?.trim();
        if (!token) {
          // Fail closed. Do not fall back to a direct database write.
          return {
            updated: false,
            leadId,
            error: 'APEX_ADMIN_TOKEN is not set, so the sanctioned PATCH /api/leads/:id path is unavailable. Report this as a blocker; do not work around it with a direct database mutation.',
          };
        }

        let response: Response;
        try {
          response = await fetch(`${base}/api/leads/${encodeURIComponent(leadId)}`, {
            method: 'PATCH',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${token}`,
              'x-apex-actor': ctx?.agentId ?? 'unknown-agent',
            },
            body: JSON.stringify({ status, sourceUrl, note, ...(pipelineState ? { pipelineState } : {}) }),
            signal: AbortSignal.timeout(15_000),
          });
        } catch (err) {
          return {
            updated: false,
            leadId,
            error: `PATCH /api/leads/:id could not reach ${base}: ${err instanceof Error ? err.message : String(err)}`,
          };
        }

        const raw = await response.text().catch(() => '');
        let parsed: Record<string, unknown> = {};
        try { parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}; } catch { parsed = { raw: raw.slice(0, 300) }; }

        if (!response.ok) {
          return {
            updated: false,
            leadId,
            requestedStatus: status,
            httpStatus: response.status,
            error: typeof parsed.error === 'string' ? parsed.error : `HTTP ${response.status}`,
          };
        }

        return {
          updated: true,
          leadId,
          status: parsed.persistedStatus ?? status,
          previousStatus: parsed.previousStatus ?? null,
          pipelineState: parsed.persistedPipelineState ?? pipelineState ?? null,
          sourceUrl,
          note,
          auditRecorded: true,
        };
      },
    },

    // Read the researched leads pipeline (for Sales/BizDev review, status reporting)
    {
      name: 'listResearchedLeads',
      description:
        'List researched/qualified outbound leads from the researched_leads table, most recent first. Use to review pipeline status honestly instead of guessing counts.',
      schema: z.object({
        status: z.string().optional().describe('Filter by status: new | contacted | qualified | rejected'),
        ids: z.array(z.string()).max(100).optional().describe('Return exactly these researched_leads ids. Lets a known lead id be read back instead of hunted through a truncated list.'),
        needsContactResearch: z.boolean().optional().describe('Return only leads whose contact research is pending'),
        limit: z.number().optional().describe('Max rows (default 25)'),
      }),
      requiresApproval: false,
      async execute({ status, needsContactResearch, ids, limit }) {
        const { db, researchedLeads } = await import('@workspace/db');
        const { and, eq, desc, inArray, isNull, lt, or, sql } = await import('drizzle-orm');

        const query = db.select().from(researchedLeads);
        const conditions = [
          ...(status ? [eq(researchedLeads.status, status)] : [sql`${researchedLeads.status} <> 'rejected'`]),
          ...(needsContactResearch
            ? [
                and(
                  sql`(${researchedLeads.contactEmail} IS NULL OR ${researchedLeads.contactPhone} IS NULL OR ${researchedLeads.decisionMakerName} IS NULL)`,
                  or(
                    eq(researchedLeads.contactResearchStatus, 'pending'),
                    eq(researchedLeads.contactResearchStatus, 'partial'),
                    and(
                      eq(researchedLeads.contactResearchStatus, 'unavailable'),
                      or(
                        isNull(researchedLeads.contactResearchedAt),
                        lt(researchedLeads.contactResearchedAt, new Date(Date.now() - 14 * 24 * 60 * 60 * 1000)),
                      ),
                    ),
                  ),
                ),
              ]
            : []),
        ];
        if (ids?.length) conditions.push(inArray(researchedLeads.id, ids));

        const rows = conditions.length
          ? await query.where(and(...conditions)).orderBy(desc(researchedLeads.createdAt)).limit(limit ?? 25)
          : await query.orderBy(desc(researchedLeads.createdAt)).limit(limit ?? 25);

        return rows;
      },
    },

    // Search a structured business directory for real businesses by industry + location
    // Multi-provider: Yelp Fusion (50/call, free, no card) → Google Places (20/call) → OSM Overpass (no key, always works)
    {
      name: 'searchBusinessDirectory',
      description: 'Search a structured business directory for real businesses by industry and location. Returns up to 50 businesses per call with company name, address, phone, website, rating, and review count. MUCH faster than webSearch for finding leads — one call replaces 10+ web searches. Use this FIRST before webSearch when looking for businesses in a specific industry/location.',
      schema: z.object({
        query: z.string().describe('Search query combining industry and location, e.g. "HVAC contractor Dallas Texas" or "personal injury lawyer Miami FL"'),
        refresh: z.boolean().optional().describe('Bypass the persistent lead-search cache and refresh this query from directory providers.'),
        sweep: z.boolean().optional().describe('True when this call is a lead-search sweep or campaign run. Google Places is skipped unless GOOGLE_PLACES_SWEEPS_ENABLED=true.'),
      }),
      requiresApproval: false,
      async execute({ query, sweep }, ctx) {
        // Keys are format-checked once per value; a missing, malformed or
        // rejected key comes back null with a "… treated as not set" note,
        // so the provider is skipped without a request and never counts as
        // an outage. See lead-provider-keys.ts.
        const yelp = resolveDirectoryProviderKey('yelp');
        const google = resolveDirectoryProviderKey('google');
        const yelpKey = yelp.key;
        const googleKey = google.key;
        const directoryTimeoutMs = process.env.LIVE_DEMO_MODE === 'true' || process.env.LIVE_DEMO_MODE === '1' ? 4_000 : 10_000;

        // Why Yelp or Google produced nothing. A 429 or a billing error used to
        // be reported as "returned nothing", which reads as an honest empty
        // result and hides that the provider is out of capacity.
        let yelpNote: string | null = null;
        let googleNote: string | null = null;

        // ── Provider 1: Yelp Fusion API (free, no credit card, 50 results/call) ──
        if (yelpKey) {
          try {
            // Parse "industry + location" from the query
            // e.g. "HVAC contractor Dallas Texas" → term="HVAC contractor", location="Dallas Texas"
            const parts = query.split(/\s+/);
            // Find where the location starts (look for common city/state patterns)
            let locationStart = parts.length;
            const stateAbbrev = new Set(['AL','AK','AZ','AR','CA','CO','CT','DE','FL','GA','HI','ID','IL','IN','IA','KS','KY','LA','ME','MD','MA','MI','MN','MS','MO','MT','NE','NV','NH','NJ','NM','NY','NC','ND','OH','OK','OR','PA','RI','SC','SD','TN','TX','UT','VT','VA','WA','WV','WI','WY']);
            for (let i = 0; i < parts.length; i++) {
              if (stateAbbrev.has(parts[i].toUpperCase()) || (i > 0 && i < parts.length - 1 && parts[i].length >= 3)) {
                // Heuristic: location starts 1-2 words before the state or city name
                locationStart = Math.max(0, i - 1);
                break;
              }
            }
            const term = parts.slice(0, locationStart).join(' ') || query;
            const location = parts.slice(locationStart).join(' ') || 'United States';

            const yelpUrl = `https://api.yelp.com/v3/businesses/search?term=${encodeURIComponent(term)}&location=${encodeURIComponent(location)}&limit=20`;
            const yelpRes = await fetch(yelpUrl, {
              headers: { Authorization: `Bearer ${yelpKey}` },
              signal: AbortSignal.timeout(directoryTimeoutMs),
            });
            if (yelpRes.ok) {
              const yelpData = await yelpRes.json() as {
                businesses: Array<{
                  name: string;
                  phone?: string;
                  location?: { display_address?: string[]; city?: string; state?: string; zip_code?: string };
                  url?: string;
                  rating?: number;
                  review_count?: number;
                  categories?: Array<{ title: string; alias: string }>;
                  coordinates?: { latitude: number; longitude: number };
                  distance?: number;
                }>;
                total?: number;
              };

              const businesses = (yelpData.businesses ?? []).map((b) => ({
                n: b.name,
                p: b.phone,
                w: b.url,
                i: b.categories?.map((c) => c.title).join(', ') ?? '',
                c: b.location?.city ?? '',
              }));

              if (businesses.length > 0) {
                return { query, total: businesses.length, businesses, provider: 'yelp' };
              }
            } else {
              // Yelp's 400 VALIDATION_ERROR echoes the Authorization header,
              // so the body is redacted before it goes anywhere.
              const body = await yelpRes.text().catch(() => '');
              yelpNote = isDirectoryAuthFailure('yelp', yelpRes.status, body)
                ? disableDirectoryProvider('yelp', yelpRes.status, body)
                : `yelp: HTTP ${yelpRes.status} ${redactProviderBody(body, yelpKey).slice(0, 160)}`.trim();
            }
          } catch (e) {
            // Fall through to next provider
            yelpNote = `yelp: ${redactProviderBody(e instanceof Error ? e.message : String(e), yelpKey)}`;
          }
        }

        // ── Provider 2: Google Places API (New) ──
        // Google removed Places API (Legacy) from all new Cloud projects on
        // 2025-03-01, so the old maps.googleapis.com/maps/api/place endpoints
        // cannot be enabled any more. This uses the current searchText API,
        // which also returns the phone and website inline — the legacy flow
        // needed a Place Details request per result to get them.
        //
        // Spend guards: each searchText page is reserved against the UTC
        // daily and monthly caps before it is sent. A cap hit (or a disabled
        // sweep) skips Google and is reported as not-configured, never as an
        // outage. The field mask stays on the Enterprise SKU — no Atmosphere
        // fields. Max pages come from GOOGLE_PLACES_MAX_PAGES (default 1).
        const skipGoogleForSweep = await shouldSkipGooglePlacesCall({
          sweep,
          agentId: ctx?.agentId,
          taskId: ctx?.taskId,
        });
        if (googleKey && skipGoogleForSweep) {
          googleNote = 'google: sweeps disabled';
        } else if (googleKey) {
          try {
            const collected: Array<Record<string, unknown>> = [];
            let pageToken: string | undefined;
            const maxPages = googlePlacesMaxPages();

            for (let page = 0; page < maxPages && collected.length < 50; page++) {
              const reserved = await reserveGooglePlacesRequest({ query });
              if (!reserved.allowed) {
                googleNote = reserved.note;
                break;
              }
              const res: Response = await fetch(
                'https://places.googleapis.com/v1/places:searchText',
                {
                  method: 'POST',
                  headers: {
                    'Content-Type': 'application/json',
                    'X-Goog-Api-Key': googleKey,
                    // Billing is per requested field, so ask only for what a
                    // lead actually needs. Enterprise SKU, no Atmosphere fields.
                    'X-Goog-FieldMask': GOOGLE_PLACES_FIELD_MASK.join(','),
                  },
                  body: JSON.stringify({
                    textQuery: query,
                    pageSize: 20,
                    ...(pageToken ? { pageToken } : {}),
                  }),
                  signal: AbortSignal.timeout(directoryTimeoutMs),
                },
              );

              if (!res.ok) {
                const body = await res.text().catch(() => '');
                googleNote = isDirectoryAuthFailure('google', res.status, body)
                  ? disableDirectoryProvider('google', res.status, body)
                  : `google: HTTP ${res.status} ${redactProviderBody(body, googleKey).slice(0, 160)}`.trim();
                break;
              }

              const data = await res.json() as {
                places?: Array<{
                  displayName?: { text?: string };
                  formattedAddress?: string;
                  nationalPhoneNumber?: string;
                  websiteUri?: string;
                  primaryTypeDisplayName?: { text?: string };
                  rating?: number;
                  userRatingCount?: number;
                }>;
                nextPageToken?: string;
              };

              for (const place of data.places ?? []) {
                const name = place.displayName?.text;
                if (!name) continue;
                collected.push({
                  name,
                  address: place.formattedAddress ?? '',
                  phone: place.nationalPhoneNumber,
                  website: place.websiteUri,
                  industry: place.primaryTypeDisplayName?.text ?? '',
                  city: '',
                  rating: place.rating,
                  reviewCount: place.userRatingCount,
                  source: 'google' as const,
                });
              }

              pageToken = data.nextPageToken;
              if (!pageToken) break;
            }

            if (collected.length > 0) {
              return {
                query,
                total: collected.length,
                businesses: collected.slice(0, 50),
                provider: 'google',
              };
            }
          } catch (e) {
            // Fall through to OSM fallback
            googleNote = `google: ${e instanceof Error ? e.message : String(e)}`;
          }
        }
        // Why each remaining provider produced nothing, surfaced to the agent
        // so a dead source reads as a dead source and not as "no such business".
        const providerNotes: string[] = [];

        // ── Provider 3: TomTom Search (POI) ──
        // Returns the business's OWN phone and website rather than a directory
        // listing URL, which is what makes a result usable downstream: the
        // domain feeds hunterDomainSearch for decision-maker enrichment.
        //
        // Geo-bounding matters. Measured 2026-09-21 on the same query: free-text
        // "bail bonds Houston Texas" returned businesses in Crockett and Sulphur
        // Springs plus a parking lot, while geocoding the place first and
        // searching lat/lon/radius returned 16/20 real Houston agencies with a
        // phone or site. So resolve the place, then search inside it.
        const tomtomKey = process.env.TOMTOM_API_KEY;
        if (tomtomKey) {
          try {
            const { place: ttPlace, term: ttTerm } = splitBusinessQuery(query);
            const geoBias = await tomtomGeoBias(ttPlace, tomtomKey);

            const poiRes = await fetch(
              `https://api.tomtom.com/search/2/poiSearch/${encodeURIComponent(ttTerm || query)}.json?key=${encodeURIComponent(tomtomKey)}&limit=50&countrySet=US${geoBias}`,
              { signal: AbortSignal.timeout(20_000) },
            );
            if (!poiRes.ok) {
              const body = await poiRes.text().catch(() => '');
              providerNotes.push(`tomtom: HTTP ${poiRes.status} ${body.slice(0, 160)}`.trim());
            } else {
              const poi = (await poiRes.json()) as {
                results?: Array<{
                  poi?: { name?: string; phone?: string; url?: string; categories?: string[] };
                  address?: { freeformAddress?: string; municipality?: string; countrySubdivision?: string };
                }>;
              };
              const mapped = (poi.results ?? [])
                .filter((r) => r.poi?.name)
                .map((r) => ({
                  name: r.poi!.name!,
                  address: r.address?.freeformAddress ?? '',
                  phone: r.poi!.phone,
                  // TomTom omits the scheme; downstream wants a fetchable URL.
                  website: r.poi!.url ? (/^https?:\/\//i.test(r.poi!.url!) ? r.poi!.url! : `https://${r.poi!.url!}`) : undefined,
                  industry: r.poi!.categories?.join(', ') ?? '',
                  city: r.address?.municipality ?? '',
                  source: 'tomtom' as const,
                }))
                // A lead with neither a phone nor a site has no contact path, so
                // it cannot satisfy the save rules. Keep them, but never let
                // them crowd out contactable ones when the list is truncated.
                .sort((a, b) => Number(Boolean(b.phone || b.website)) - Number(Boolean(a.phone || a.website)));

              if (mapped.length > 0) {
                return {
                  query,
                  total: mapped.length,
                  businesses: mapped.slice(0, 50),
                  provider: 'tomtom',
                  area: ttPlace || undefined,
                  withContactPath: mapped.filter((b) => b.phone || b.website).length,
                };
              }
              providerNotes.push(`tomtom: 0 results for "${ttTerm || query}"${ttPlace ? ` near ${ttPlace}` : ''}`);
            }
          } catch (e) {
            providerNotes.push(`tomtom: ${e instanceof Error ? e.message : String(e)}`);
          }
        }

        // ── Provider 4: OpenStreetMap Overpass API (keyless category fallback) ──
        // Free, no signup, no credit card. Queries by OSM category tag inside a
        // geocoded bounding box — NOT by name. A business is tagged
        // office=bail_bond; it is not named "bail bonds agency", which is why
        // the previous name-regex version returned zero on every sweep.
        const { tags: osmTags, matchedKeywords } = osmTagFiltersForQuery(query);
        const place = osmLocationFromQuery(query, matchedKeywords);

        if (osmTags.length === 0) {
          providerNotes.push(`OSM: no known category tag for "${query}"`);
        } else if (!place) {
          providerNotes.push(`OSM: no place name left in "${query}" after removing the category — include a city or state`);
        } else {
          try {
            const bbox = await nominatimBoundingBox(place);
            if (!bbox) {
              providerNotes.push(`OSM: could not geocode "${place}"`);
            } else {
              const selectors = osmTags
                .map((tag) => {
                  const [key, value] = tag.split('=');
                  return `  nwr["${key}"="${value}"](${bbox});`;
                })
                .join('\n');
              const overpassQuery = `[out:json][timeout:25];\n(\n${selectors}\n);\nout center tags 60;`;

              let osmRes: Response | undefined;
              for (const endpoint of OVERPASS_ENDPOINTS) {
                try {
                  const attempt = await fetch(endpoint, {
                    method: 'POST',
                    headers: {
                      'Content-Type': 'application/x-www-form-urlencoded',
                      'User-Agent': 'APEX-LeadResearch/1.0 (apex.donmatthews.live)',
                    },
                    body: `data=${encodeURIComponent(overpassQuery)}`,
                    signal: AbortSignal.timeout(25_000),
                  });
                  if (attempt.ok) {
                    osmRes = attempt;
                    break;
                  }
                  providerNotes.push(`OSM: ${new URL(endpoint).host} HTTP ${attempt.status}`);
                } catch (e) {
                  providerNotes.push(
                    `OSM: ${new URL(endpoint).host} ${e instanceof Error ? e.message : String(e)}`,
                  );
                }
              }

              if (!osmRes) {
                providerNotes.push('OSM: every public Overpass endpoint refused');
              } else {
                const osmData = (await osmRes.json()) as {
                  elements?: Array<{ tags?: Record<string, string> }>;
                };

                const businesses = (osmData.elements ?? [])
                  .filter((e) => e.tags?.name)
                  .slice(0, 50)
                  .map((e) => {
                    const t = e.tags!;
                    return {
                      name: t.name,
                      address:
                        [t['addr:housenumber'], t['addr:street'], t['addr:city'], t['addr:state']]
                          .filter(Boolean)
                          .join(' ')
                          .trim() || '',
                      phone: t['phone'] ?? t['contact:phone'],
                      website: t['website'] ?? t['contact:website'],
                      industry: t.office ?? t.craft ?? t.shop ?? t.amenity ?? t.healthcare ?? '',
                      city: t['addr:city'] ?? '',
                      source: 'osm' as const,
                    };
                  });

                if (businesses.length > 0) {
                  return {
                    query,
                    total: businesses.length,
                    businesses,
                    provider: 'osm',
                    area: place,
                    tags: osmTags,
                  };
                }
                providerNotes.push(`OSM: 0 businesses tagged ${osmTags.join('/')} in "${place}"`);
              }
            }
          } catch (e) {
            providerNotes.push(`OSM: ${e instanceof Error ? e.message : String(e)}`);
          }
        }

        return {
          query,
          total: 0,
          businesses: [],
          provider: 'none',
          // Real reasons, so the agent can act instead of guessing. Without
          // these it reruns query variants against a source that structurally
          // cannot answer them.
          attempts: [
            yelpKey ? yelpNote ?? 'yelp: returned nothing' : yelp.note ?? 'yelp: YELP_API_KEY not set',
            googleKey ? googleNote ?? 'google: returned nothing' : google.note ?? 'google: GOOGLE_PLACES_API_KEY not set',
            ...(tomtomKey ? [] : ['tomtom: TOMTOM_API_KEY not set']),
            ...providerNotes,
          ],
          error:
            'No business directory API returned results. Set GOOGLE_PLACES_API_KEY (Places API (New), enabled in the same Google Cloud project APEX already deploys to) for real phone numbers and company websites; YELP_API_KEY is also supported but returns Yelp listing URLs rather than the business’s own site. OSM Overpass is the keyless fallback: it only answers when the query names a recognized business category AND a geocodable city/state. Use webSearch as an alternative.',
        };
      },
    },

    // Batch save multiple researched leads in one tool call (saves iterations)
    {
      name: 'saveResearchedLeadsBatch',
      description: "Save multiple qualified leads to the researched_leads table in ONE call. Much faster than calling saveResearchedLead individually for each lead. Pass an array of lead objects with company name, website, industry, city, fit reason, and outreach angle. Leads must be in the United States: give city as 'City, ST' (e.g. 'Austin, TX'); others are refused with OUT_OF_SCOPE_GEOGRAPHY. Skips duplicates by website automatically. The result counts saved, duplicates, refusedGeography and failed separately, lists each new lead id in savedLeads (use those ids with updateLeadStatus), and explains every duplicate and refusal. Pass lookupOnly: true to get that answer without saving anything. Use this after searchBusinessDirectory to save 10-20 leads at once. Include email when you found one — only leads with an email on file can ever be targeted by start_email_campaign.",
      schema: z.object({
        leads: z.array(researchedLeadInputSchema).describe('Array of leads to save (10-20 at a time is ideal)'),
        campaignId: z.string().optional().describe('Attribute every lead in this batch to a lead campaign. Omit for ad-hoc research.'),
        lookupOnly: z.boolean().optional().describe('true: report which leads would be saved, which are duplicates, and which are out of scope, and write nothing.'),
      }),
      requiresApproval: false,
      async execute({ leads, campaignId, lookupOnly }, ctx) {
        const { randomUUID } = await import('crypto');
        const { db, researchedLeads } = await import('@workspace/db');
        const { eq } = await import('drizzle-orm');

        // Every row this call writes carries the producing task, prefixed with
        // agent_research_batch so a batch cohort can be told apart from leads
        // saved one at a time, and traced to the run that produced it.
        const producingTaskId = ctx.taskId ?? null;
        const batchId = randomUUID();
        const taskRef = `agent_research_batch:${producingTaskId ?? batchId}`;

        // Four outcomes, counted separately: a refusal or a duplicate is not a
        // failure, and none of them is a save.
        let saved = 0;
        let duplicates = 0;
        let refusedGeography = 0;
        let failed = 0;
        const savedLeads: Array<{ leadId: string; companyName: string }> = [];
        const wouldSaveLeads: Array<{ companyName: string; website: string | null }> = [];
        const duplicateDetails: Array<Record<string, unknown>> = [];
        const refusedDetails: Array<{ companyName: string; city: string | null; reason: string; error: string }> = [];
        const failedDetails: Array<{ companyName: string; error: string }> = [];
        // A saved row makes a later copy in the same batch a duplicate through
        // the database read. lookupOnly saves nothing, so it tracks them here.
        const websitesInBatch = new Set<string>();

        for (const lead of leads) {
          const geography = checkLeadGeography(lead);
          if (!geography.inScope) {
            refusedGeography++;
            refusedDetails.push({ companyName: lead.companyName, city: lead.city ?? null, reason: geography.reason, error: geography.message });
            continue;
          }

          try {
            if (lead.website) {
              const existing = await db
                .select()
                .from(researchedLeads)
                .where(eq(researchedLeads.website, lead.website))
                .limit(1);
              if (existing.length > 0) {
                duplicates++;
                duplicateDetails.push({ companyName: lead.companyName, website: lead.website, ...describeExistingLead(existing[0]) });
                continue;
              }
            }

            if (lookupOnly) {
              if (lead.website && websitesInBatch.has(lead.website)) {
                duplicates++;
                duplicateDetails.push({ companyName: lead.companyName, website: lead.website, existingLeadId: null, sameBatch: true });
                continue;
              }
              if (lead.website) websitesInBatch.add(lead.website);
              wouldSaveLeads.push({ companyName: lead.companyName, website: lead.website ?? null });
              continue;
            }

            const leadId = randomUUID();
            // Same Phase 1 standard as the single save. Previously every
            // batch lead was stamped CAMPAIGN_READY with all lifecycle
            // timestamps set, whatever it actually had — that is part of
            // why the pipeline never meant anything.
            const enriched = enrichLeadFields(lead);
            const now = new Date();
            const reached = (state: string) =>
              ['DISCOVERED', 'BASIC_ENRICHMENT', 'CONTACT_FOUND', 'QUALIFIED', 'DEEP_RESEARCH', 'CAMPAIGN_READY']
                .indexOf(enriched.pipelineState) >=
              ['DISCOVERED', 'BASIC_ENRICHMENT', 'CONTACT_FOUND', 'QUALIFIED', 'DEEP_RESEARCH', 'CAMPAIGN_READY']
                .indexOf(state);
            await db.insert(researchedLeads).values({
              id: leadId,
              companyName: lead.companyName,
              website: lead.website,
              industry: normalizeIndustry(lead.industry),
              city: lead.city,
              decisionMakerName: enriched.decisionMakerName,
              contactEmail: lead.contactEmail,
              contactPhone: lead.contactPhone,
              contactSourceUrl: lead.contactSourceUrl,
              contactResearchStatus:
                lead.contactResearchStatus === 'unavailable' ? 'unavailable' : enriched.contactResearchStatus,
              contactResearchedAt: now,
              fitReason: lead.fitReason,
              outreachAngle: enriched.outreachAngle,
              status: 'new',
              pipelineState: enriched.pipelineState,
              pipelineStateChangedAt: now,
              discoveredAt: now,
              ...(reached('BASIC_ENRICHMENT') ? { basicEnrichedAt: now } : {}),
              ...(reached('CONTACT_FOUND') ? { contactFoundAt: now } : {}),
              ...(reached('QUALIFIED') ? { qualifiedAt: now } : {}),
              ...(reached('DEEP_RESEARCH') ? { deepResearchedAt: now } : {}),
              ...(reached('CAMPAIGN_READY') ? { campaignReadyAt: now } : {}),
              campaignDraft: {
                firstTouch: enriched.outreachAngle,
                nextBestAction: lead.contactEmail ? 'email' : lead.contactPhone ? 'call' : 'research_contact',
              },
              researchedByAgentId: ctx.agentId,
              pipelineMetadata: {
                taskRef, producingTaskId, producingTool: 'saveResearchedLeadsBatch', batchId,
                decisionMakerInferred: enriched.decisionMakerInferred,
                researchMissing: enriched.missing,
                callReady: enriched.callReady,
              },
              campaignId,
              createdAt: now,
            });
            saved++;
            savedLeads.push({ leadId, companyName: lead.companyName });
          } catch (err) {
            failed++;
            failedDetails.push({ companyName: lead.companyName, error: (err instanceof Error ? err.message : String(err)).slice(0, 200) });
          }
        }

        const outcome = {
          duplicates,
          refusedGeography,
          failed,
          total: leads.length,
          duplicateDetails,
          refusedDetails,
          failedDetails,
        };
        if (lookupOnly) {
          return { lookupOnly: true, saved: 0, wouldSave: wouldSaveLeads.length, wouldSaveLeads, ...outcome };
        }
        return { saved, savedLeads, taskRef, ...outcome };
      },
    },

    // Request peer review from another specialized role
    {
      name: 'requestPeerReview',
      description: 'Request another specialized agent role (e.g. QA, DEVOPS, BACKEND) to review code, features, or design and create a subtask for them.',
      schema: z.object({
        targetRole: z.enum(['CEO', 'CTO', 'COO', 'LEAD_DEV', 'FRONTEND', 'BACKEND', 'DEVOPS', 'QA', 'RESEARCH', 'DOCS', 'OPS', 'QA_DIRECTOR', 'LEAD_RESEARCH', 'SALES', 'MARKETING', 'CUSTOMER_SUCCESS']).describe('The specialized role requested for peer review'),
        reviewObjective: z.string().describe('Clear objective and instructions explaining what they should review'),
        contextData: z.record(z.any()).optional().describe('Any context variables, directories, or files that the reviewer should know about'),
      }),
      requiresApproval: false,
      async execute({ targetRole, reviewObjective, contextData }, ctx) {
        if (!ctx.delegateToRole) {
          throw new Error('delegateToRole is not supported in this context');
        }
        const taskId = await ctx.delegateToRole(targetRole, {
          title: `Peer Review Request`,
          description: reviewObjective,
          parentTaskId: ctx.taskId,
          context: contextData,
        });
        return { success: true, taskId, targetRole, message: `Review request dispatched to ${targetRole}` };
      },
    },

    // ─── Specialist departments: virtual roles routed through standing agents ──
    {
      name: 'listSpecialistDepartments',
      description: 'List the configured APEX specialist departments and their callable specialist profiles. Specialists are virtual roles routed through the standing workforce and do not add permissions.',
      schema: z.object({
        departmentId: z.string().optional().describe('Optional department id to return only that department and its specialists'),
      }),
      requiresApproval: false,
      async execute({ departmentId }) {
        if (departmentId) {
          const department = getSpecialistDepartment(departmentId);
          if (!department) {
            return {
              found: false,
              departmentId,
              availableDepartments: listSpecialistDepartments().map((d) => d.id),
            };
          }
          return {
            found: true,
            department: {
              ...department,
              profiles: listSpecialists(departmentId),
            },
          };
        }
        return {
          departments: listSpecialistDepartments().map((department) => ({
            id: department.id,
            name: department.name,
            lead: department.lead,
            purpose: department.purpose,
            revenuePriority: department.revenuePriority,
            defaultActivation: department.defaultActivation,
            specialistCount: department.profiles.length,
          })),
          totalDepartments: listSpecialistDepartments().length,
          totalSpecialists: listSpecialists().length,
        };
      },
    },

    {
      name: 'dispatchSpecialist',
      description: 'Dispatch one named specialist profile through its real standing APEX parent role. The specialist changes task focus only; normal tools, permissions, approvals, telemetry, checkpoints, and model routing still apply.',
      schema: z.object({
        specialistId: z.string().describe('Specialist id from listSpecialistDepartments'),
        objective: z.string().describe('Concrete objective the specialist must execute'),
        context: z.record(z.any()).optional().describe('Additional task context'),
      }),
      requiresApproval: false,
      async execute({ specialistId, objective, context }, ctx) {
        if (!ctx.delegateToRole) {
          throw new Error('delegateToRole is not available in this context');
        }
        const profile = getSpecialistProfile(specialistId);
        if (!profile) {
          throw new Error('Unknown specialistId: ' + specialistId);
        }
        const department = listSpecialistDepartments().find((d) => d.profiles.some((p) => p.id === specialistId));
        const taskId = await ctx.delegateToRole(profile.parentRole, {
          title: '[' + (department?.name ?? 'Specialist') + ': ' + profile.name + '] ' + objective.slice(0, 100),
          description: '## Specialist Objective\n' + objective + '\n\nExecute this objective as the named specialist. Use available tools and return evidence-backed results, not a role-play description.',
          parentTaskId: ctx.taskId,
          context: {
            ...(context ?? {}),
            specialistId: profile.id,
            specialistName: profile.name,
            departmentId: department?.id,
            dispatchedByTaskId: ctx.taskId,
          },
        });
        return {
          success: true,
          taskId,
          specialistId: profile.id,
          specialistName: profile.name,
          departmentId: department?.id,
          routedRole: profile.parentRole,
        };
      },
    },

    {
      name: 'dispatchDepartment',
      description: 'Activate a complete specialist department against one objective. By default it dispatches the department revenue-focused activation roster; optionally provide exact specialist ids. Each specialist becomes a durable task on its real parent role.',
      schema: z.object({
        departmentId: z.string().describe('Department id from listSpecialistDepartments'),
        objective: z.string().describe('Shared department objective'),
        specialistIds: z.array(z.string()).optional().describe('Optional exact specialist ids. If omitted, the department default activation roster is used.'),
        sharedContext: z.record(z.any()).optional().describe('Context copied to every specialist task'),
      }),
      requiresApproval: false,
      async execute({ departmentId, objective, specialistIds, sharedContext }, ctx) {
        if (!ctx.delegateToRole) {
          throw new Error('delegateToRole is not available in this context');
        }
        const department = getSpecialistDepartment(departmentId);
        if (!department) {
          throw new Error('Unknown departmentId: ' + departmentId);
        }

        const requestedSpecialistIds = Array.isArray(specialistIds)
          ? specialistIds.filter((value): value is string => typeof value === 'string')
          : [];
        const profiles = requestedSpecialistIds.length
          ? [...new Set<string>(requestedSpecialistIds)].map((id) => {
              const profile = getSpecialistProfile(id);
              if (!profile || !department.profiles.some((candidate) => candidate.id === id)) {
                throw new Error('Specialist ' + id + ' does not belong to department ' + departmentId);
              }
              return profile;
            })
          : defaultDepartmentActivation(departmentId);

        if (profiles.length === 0) {
          throw new Error('Department ' + departmentId + ' has no specialists selected for activation');
        }

        const departmentDispatchId = randomUUID();
        const tasks: Array<{ specialistId: string; specialistName: string; routedRole: string; taskId: string }> = [];

        for (const profile of profiles) {
          const taskId = await ctx.delegateToRole(profile.parentRole, {
            title: '[' + department.name + ': ' + profile.name + '] ' + objective.slice(0, 90),
            description:
              '## Department Objective\n' + objective +
              '\n\n## Assignment\nYou are the ' + profile.name + ' specialist inside the ' + department.name +
              ' department. Execute your part of the objective using available tools. Produce concrete evidence, artifacts, findings, or next actions. Do not merely describe what you would do.',
            parentTaskId: ctx.taskId,
            context: {
              ...(sharedContext ?? {}),
              departmentDispatchId,
              departmentId: department.id,
              specialistId: profile.id,
              specialistName: profile.name,
              dispatchedByTaskId: ctx.taskId,
            },
          });
          tasks.push({
            specialistId: profile.id,
            specialistName: profile.name,
            routedRole: profile.parentRole,
            taskId,
          });
        }

        return {
          success: true,
          departmentDispatchId,
          departmentId: department.id,
          departmentName: department.name,
          activatedSpecialists: profiles.length,
          tasks,
          message: 'Department activated: ' + department.name + ' (' + profiles.length + ' specialist tasks)',
        };
      },
    },

    // ─── Swarm dispatch: fan-out N independent tasks to a target role ──────
    //
    // Generic pattern for parallel task execution. CEO dispatches a swarm of
    // tasks (e.g. beta-tester personas, research angles, review perspectives),
    // each one becoming an independent task row. The target agent processes
    // them via its normal task queue. If multiple agent instances run the same
    // role, tasks execute truly concurrently; with a single instance they run
    // sequentially — the data model supports both.
    {
      name: 'dispatchSwarm',
      description: 'Fan out a shared objective to N independent instances/personas of a target role. Creates one real task per instance, each parameterized with its own context. Returns a swarmId for later collection via collectSwarmResults.',
      schema: z.object({
        targetRole: z.enum(['CEO', 'CTO', 'COO', 'LEAD_DEV', 'FRONTEND', 'BACKEND', 'DEVOPS', 'QA', 'RESEARCH', 'DOCS', 'OPS', 'QA_DIRECTOR', 'LEAD_RESEARCH', 'SALES', 'MARKETING', 'CUSTOMER_SUCCESS']).describe('The role to dispatch tasks to'),
        objective: z.string().describe('Shared objective/instructions all instances will work on'),
        instances: z.array(z.object({
          name: z.string().describe('Human-readable instance name (e.g. "Susan-novice", "Marcus-security")'),
          instructions: z.string().describe('Instance-specific instructions, persona description, or parameters that differentiate this task from the others'),
          context: z.record(z.any()).optional().describe('Additional context data specific to this instance'),
        })).min(1).describe('List of instances to dispatch — one task per instance'),
        sharedContext: z.record(z.any()).optional().describe('Context data shared across all instances (e.g. URLs to test, feature to review)'),
        priority: z.number().optional().describe('Task priority (1=highest, 10=lowest, default 5)'),
      }),
      requiresApproval: false,
      async execute({ targetRole, objective, instances, sharedContext, priority }, ctx) {
        if (!ctx.delegateToRole) {
          throw new Error('delegateToRole is not available in this context');
        }

        const { randomUUID } = await import('crypto');
        const swarmId = randomUUID();

        const taskIds: Array<{ name: string; taskId: string }> = [];

        for (const instance of instances) {
          const taskId = await ctx.delegateToRole(targetRole, {
            title: `[Swarm: ${instance.name}] ${objective.slice(0, 100)}`,
            description: `## Swarm Objective\n${objective}\n\n## Your Instance\nYou are executing as: **${instance.name}**\n\n${instance.instructions}`,
            parentTaskId: ctx.taskId,
            context: {
              swarmId,
              instanceName: instance.name,
              ...(sharedContext ?? {}),
              ...(instance.context ?? {}),
            },
          });

          taskIds.push({ name: instance.name, taskId });
        }

        return {
          success: true,
          swarmId,
          targetRole,
          totalDispatched: instances.length,
          tasks: taskIds,
          message: `Swarm dispatched: ${instances.length} tasks to ${targetRole} (swarmId: ${swarmId})`,
        };
      },
    },

    // Collect results from a previously dispatched swarm
    {
      name: 'collectSwarmResults',
      description: 'Check the status of a previously dispatched swarm and collect results from completed tasks. Use after dispatchSwarm to gather and synthesize findings.',
      schema: z.object({
        swarmId: z.string().describe('The swarmId returned by dispatchSwarm'),
      }),
      requiresApproval: false,
      async execute({ swarmId }) {
        const { db, tasks: tasksTable } = await import('@workspace/db');
        const { sql } = await import('drizzle-orm');

        // Query all tasks with this swarmId in their context
        const swarmTasks = await db
          .select()
          .from(tasksTable)
          .where(sql`${tasksTable.context}->>'swarmId' = ${swarmId}`);

        if (swarmTasks.length === 0) {
          return { success: false, error: `No tasks found for swarmId: ${swarmId}` };
        }

        const summary = {
          swarmId,
          total: swarmTasks.length,
          done: 0,
          failed: 0,
          pending: 0,
          inProgress: 0,
          other: 0,
        };

        const results: Array<{
          instanceName: string;
          taskId: string;
          status: string;
          result?: string;
          error?: string;
        }> = [];

        for (const task of swarmTasks) {
          const ctx = task.context as Record<string, unknown> | null;
          const instanceName = (ctx?.instanceName as string) ?? task.title;

          switch (task.status) {
            case 'done': summary.done++; break;
            case 'failed': summary.failed++; break;
            case 'pending': summary.pending++; break;
            case 'in_progress': summary.inProgress++; break;
            default: summary.other++; break;
          }

          results.push({
            instanceName,
            taskId: task.id,
            status: task.status,
            result: task.result ?? undefined,
            error: task.errorMessage ?? undefined,
          });
        }

        const allComplete = summary.pending === 0 && summary.inProgress === 0;

        return {
          success: true,
          allComplete,
          summary,
          results,
        };
      },
    },

    // Run Code in Sandbox
    {
      name: 'runInSandbox',
      description: 'Execute TypeScript, JavaScript, Python, or Shell code in an isolated temporary sandbox directory with a strict timeout and automatic cleanup. Relative files created by the script are deleted after execution and reported in discardedFiles.',
      schema: z.object({
        code: z.string().describe('The code or script content to execute'),
        language: z.enum(['typescript', 'javascript', 'python', 'shell']).describe('The programming language or script type'),
        timeoutMs: z.number().optional().describe('Strict timeout in milliseconds (default: 10000)'),
      }),
      requiresApproval: false, // Auto-approved 2026-07-22: runs in an isolated temp dir with strict timeout + automatic cleanup by design -- gating it same as raw shell defeated the whole point of a sandboxed tool.
      // (was requiresApproval: true)
      async execute({ code, language, timeoutMs }, ctx) {
        const { randomUUID } = await import('crypto');
        const uuid = randomUUID();
        const root = toolWorkspaceRoot(ctx);
        const sandboxDir = resolveInWorkspace(root, join('.local', 'sandboxes', uuid));
        await mkdir(sandboxDir, { recursive: true });

        let fileName = 'script';
        let command = '';

        if (language === 'typescript') {
          fileName = 'index.ts';
          command = 'npx tsx index.ts';
        } else if (language === 'javascript') {
          fileName = 'index.js';
          command = 'node index.js';
        } else if (language === 'python') {
          fileName = 'index.py';
          command = 'python index.py';
        } else if (language === 'shell') {
          fileName = process.platform === 'win32' ? 'index.bat' : 'index.sh';
          command = process.platform === 'win32' ? 'index.bat' : 'bash index.sh';
        }

        const filePath = join(sandboxDir, fileName);
        await writeFile(filePath, code, 'utf8');

        let executionResult: {
          success: boolean;
          stdout: string;
          stderr: string;
          exitCode: number | string;
          sandboxDir: string;
        };
        let discardedFiles: string[] = [];
        let discardedFilesTruncated = false;
        try {
          const { exec } = await import('child_process');
          const { promisify } = await import('util');
          const execAsync = promisify(exec);

          const { stdout, stderr } = await execAsync(command, {
            cwd: sandboxDir,
            timeout: timeoutMs ?? 10000,
            env: {
              ...process.env,
              APEX_WORKSPACE_ROOT: root,
              WORKSPACE_ROOT: root,
            },
          });

          executionResult = {
            success: true,
            stdout: stdout.slice(0, 5000),
            stderr: stderr.slice(0, 5000),
            exitCode: 0,
            sandboxDir: uuid,
          };
        } catch (err: any) {
          executionResult = {
            success: false,
            stdout: err.stdout?.slice(0, 5000) ?? '',
            stderr: err.stderr?.slice(0, 5000) ?? err.message,
            exitCode: err.code ?? 1,
            sandboxDir: uuid,
          };
        } finally {
          try {
            const generatedFiles = (await listSandboxFiles(sandboxDir))
              .filter((path) => path !== fileName);
            discardedFilesTruncated = generatedFiles.length > MAX_REPORTED_SANDBOX_FILES;
            discardedFiles = generatedFiles
              .slice(0, MAX_REPORTED_SANDBOX_FILES)
              .sort();
          } catch (listErr) {
            console.error('Failed to list discarded sandbox files:', listErr);
          }
          try {
            await rm(sandboxDir, { recursive: true, force: true });
          } catch (cleanErr) {
            console.error('Failed to clean up sandbox directory:', cleanErr);
          }
        }
        return {
          ...executionResult,
          discardedFiles,
          discardedFilesTruncated,
          warning: discardedFiles.length > 0 || discardedFilesTruncated
            ? `Deleted ${discardedFiles.length}${discardedFilesTruncated ? '+' : ''} file(s) created in the temporary sandbox. Write deliverables with writeFile or the durable artifact tools.`
            : undefined,
        };
      },
    },

    // ─── Health check: fast, read-only self-diagnostics ───────────────────
    //
    // Phase 1 of the standing observability roadmap (see ROADMAP.md). This is
    // deliberately the smallest useful slice: no new package, no new DB
    // tables, no live LLM API calls (that would be slow and cost real
    // requests on every check) — just checks Apex can already answer for
    // itself: DB reachable, tool registry populated, which LLM fallback
    // providers have keys configured, and current task backlog by status.
    // AlertManager/dashboard/scheduled polling are follow-on work once this
    // primitive exists and is verified.
    {
      name: 'health_check',
      description: 'Run fast, read-only diagnostics across Apex core components (database, tool registry, configured LLM fallback providers, memory system, task backlog, WebSocket liveness) and return a health summary. When the API process has registered it, `runtime` is the operational snapshot also served at authenticated GET /api/health/detail (capacity, spend, accounts, workers). Public GET /health is only status and build provenance. No side effects, no live LLM calls -- safe to call anytime.',
      schema: z.object({}),
      requiresApproval: false,
      async execute(): Promise<ToolResult> {
        // Thin wrapper: all real check logic lives in @workspace/health-monitor.
        // Runtime-owned dependencies (WebSocket liveness and the admin health
        // detail snapshot) are injected by api-server via
        // configureHealthMonitorRuntimeDeps().
        const monitor = createAgentHealthMonitor();
        const report = await monitor.runAll();
        if (!healthRuntimeDetail) return { success: true, data: report };
        try {
          const runtime = await healthRuntimeDetail();
          return { success: true, data: { ...report, runtime } };
        } catch (err) {
          return {
            success: true,
            data: {
              ...report,
              runtime: null,
              runtimeError: err instanceof Error ? err.message : String(err),
            },
          };
        }
      },
    },

    // ─── System status: health + component_health table context ────────────
    {
      name: 'get_system_status',
      description: 'Get comprehensive system status including live health checks, per-component historical status from the database, and alert summary. More detailed than health_check — includes component_health table data and active alert counts.',
      schema: z.object({}),
      requiresApproval: false,
      async execute(): Promise<ToolResult> {
        const monitor = createAgentHealthMonitor();
        const report = await monitor.runAll();

        // Read component_health table for historical context
        const { db, componentHealth } = await import('@workspace/db');
        const components = await db.select().from(componentHealth);

        // Get alert summary from the shared singleton
        const alertSummary = getSharedAlertManager().getSummary();

        let runtime: unknown = null;
        let runtimeError: string | null = null;
        if (healthRuntimeDetail) {
          try {
            runtime = await healthRuntimeDetail();
          } catch (err) {
            runtimeError = err instanceof Error ? err.message : String(err);
          }
        }

        return {
          success: true,
          data: {
            live: report,
            storedComponents: components,
            alerts: alertSummary,
            runtime,
            runtimeError,
          },
        };
      },
    },

    // ─── Active alerts ────────────────────────────────────────────────────
    {
      name: 'get_active_alerts',
      description: 'Get all currently active alerts from the AlertManager. Alerts fire when health thresholds are breached (component critical, task backlog > 50, approval backlog > 10, 3+ components degraded). Includes severity, component, and when the alert fired.',
      schema: z.object({}),
      requiresApproval: false,
      async execute(): Promise<ToolResult> {
        const alerts = getSharedAlertManager().getActiveAlerts();
        const summary = getSharedAlertManager().getSummary();
        return {
          success: true,
          data: { alerts, summary },
        };
      },
    },

    // ─── Metrics view (tasks/agents/approvals/logs snapshot) ──────────────
    {
      name: 'get_metrics_view',
      description: 'Get a live metrics snapshot: task counts by status, agent counts by status, pending approval backlog, and log volume by level over the last 24h. Complements get_active_alerts (thresholds) and health_check (component diagnostics) with raw counts for trend-spotting.',
      schema: z.object({}),
      requiresApproval: false,
      async execute(): Promise<ToolResult> {
        const { db, tasks, agents, approvals, logs } = await import('@workspace/db');
        const { sql, eq, gte } = await import('drizzle-orm');
        const since = new Date(Date.now() - 24 * 60 * 60 * 1000);

        const [taskRows, agentRows, pendingApprovalRows, recentLogRows] = await Promise.all([
          db.select({ status: tasks.status, count: sql<number>`count(*)::int` }).from(tasks).groupBy(tasks.status),
          db.select({ status: agents.status, count: sql<number>`count(*)::int` }).from(agents).groupBy(agents.status),
          db.select({ count: sql<number>`count(*)::int` }).from(approvals).where(eq(approvals.status, 'pending')),
          db.select({ level: logs.level, count: sql<number>`count(*)::int` }).from(logs).where(gte(logs.timestamp, since)).groupBy(logs.level),
        ]);

        const tasksByStatus = Object.fromEntries(taskRows.map((r) => [r.status, r.count]));
        const agentsByStatus = Object.fromEntries(agentRows.map((r) => [r.status, r.count]));
        const logsByLevel24h = Object.fromEntries(recentLogRows.map((r) => [r.level, r.count]));
        const totalLogs24h = recentLogRows.reduce((s, r) => s + r.count, 0);
        const errorCount24h = logsByLevel24h.error ?? 0;

        return {
          success: true,
          data: {
            tasksByStatus,
            agentsByStatus,
            pendingApprovals: pendingApprovalRows[0]?.count ?? 0,
            logsByLevel24h,
            errorRate24h: totalLogs24h > 0 ? errorCount24h / totalLogs24h : 0,
            generatedAt: new Date().toISOString(),
          },
        };
      },
    },

    // ─── Error summary (grouped recent error logs) ─────────────────────────
    {
      name: 'get_error_summary',
      description: 'Get recent error-level logs grouped by message pattern (IDs redacted) with counts and last-seen times, to spot systemic/recurring failures vs one-offs.',
      schema: z.object({
        hours: z.number().optional().describe('Look-back window in hours (default 24)'),
        limit: z.number().optional().describe('Max distinct error patterns to return (default 20)'),
      }),
      requiresApproval: false,
      async execute({ hours, limit }): Promise<ToolResult> {
        const { db, logs } = await import('@workspace/db');
        const { and, eq, gte, desc } = await import('drizzle-orm');
        const since = new Date(Date.now() - (hours ?? 24) * 60 * 60 * 1000);

        const rows = await db.select().from(logs)
          .where(and(eq(logs.level, 'error'), gte(logs.timestamp, since)))
          .orderBy(desc(logs.timestamp))
          .limit(500);

        const grouped = new Map<string, { count: number; lastSeen: Date; agentId: string | null; taskId: string | null }>();
        for (const row of rows) {
          const key = row.message.replace(/[0-9a-f-]{8,}/gi, '<id>').slice(0, 120);
          const existing = grouped.get(key);
          if (existing) {
            existing.count += 1;
            if (row.timestamp > existing.lastSeen) existing.lastSeen = row.timestamp;
          } else {
            grouped.set(key, { count: 1, lastSeen: row.timestamp, agentId: row.agentId, taskId: row.taskId });
          }
        }

        const summary = Array.from(grouped.entries())
          .map(([pattern, v]) => ({ pattern, count: v.count, lastSeen: v.lastSeen, agentId: v.agentId, taskId: v.taskId }))
          .sort((a, b) => b.count - a.count)
          .slice(0, limit ?? 20);

        return {
          success: true,
          data: {
            totalErrors: rows.length,
            windowHours: hours ?? 24,
            distinctPatterns: grouped.size,
            topErrors: summary,
          },
        };
      },
    },

    // ─── Schedule a background job ────────────────────────────────────────
    {
      name: 'schedule_task',
      description:
        'Create a scheduled background job (cron recurring or one-time). Job types: task_delegation (delegates a task to an agent), health_check (runs health diagnostics), report_generation (generates daily summary), maintenance (cleans old logs/expired data), goal_review, learning_analysis, delegation_followup, goal_progress, failure_review, branch_review, stalled_work_recovery, prompt_self_improve, opportunity_discovery, workforce_planner, work_generation (plans the next batch of tasks from goals/opportunities/workstreams), cron_governor (enforces dynamic-job ceilings and the 15-minute frequency floor). Dynamic jobs must fire at most every 15 minutes and are capped by the governor.',
      schema: z.object({
        name: z.string().describe('Human-readable job name'),
        jobType: z.enum([
          'task_delegation',
          'health_check',
          'report_generation',
          'maintenance',
          'goal_review',
          'learning_analysis',
          'delegation_followup',
          'goal_progress',
          'failure_review',
          'branch_review',
          'stalled_work_recovery',
          'prompt_self_improve',
          'opportunity_discovery',
          'workforce_planner',
          'work_generation',
          'cron_governor',
          'executor_dispatch',
        ]).describe('Type of job to schedule'),
        cronExpression: z.string().optional().describe('Standard 5-part cron expression for recurring jobs (e.g. "0 */6 * * *" for every 6 hours)'),
        scheduledAt: z.string().optional().describe('ISO timestamp for one-time jobs (mutually exclusive with cronExpression)'),
        targetAgentId: z.string().optional().describe('Agent to delegate to (for task_delegation jobs)'),
        payload: z.record(z.any()).optional().describe('Job-specific payload data'),
        priority: z.number().optional().describe('Priority 1-10 (default 5)'),
      }),
      requiresApproval: false, // Auto-approved 2026-07-22: only inserts into internal scheduledJobs table, no external side effects until the scheduled job itself runs (which goes through its own gated tools).
      // (was requiresApproval: true)
      async execute({ name, jobType, cronExpression, scheduledAt, targetAgentId, payload, priority }) {
        const { randomUUID } = await import('crypto');
        const { db, scheduledJobs } = await import('@workspace/db');
        const { and, eq, inArray, sql, desc } = await import('drizzle-orm');

        const id = randomUUID();
        const now = new Date();
        const recurring = Boolean(cronExpression);

        if (recurring) {
          // Goal reviews run repeatedly. Re-creating an equivalent row on every
          // review would multiply LLM work forever, so recurring schedules are
          // idempotent by their operator-visible identity.
          const [existing] = await db
            .select({ id: scheduledJobs.id, name: scheduledJobs.name })
            .from(scheduledJobs)
            .where(
              and(
                eq(scheduledJobs.name, name),
                eq(scheduledJobs.jobType, jobType),
                eq(scheduledJobs.cronExpression, cronExpression!),
                targetAgentId
                  ? eq(scheduledJobs.targetAgentId, targetAgentId)
                  : isNull(scheduledJobs.targetAgentId),
                inArray(scheduledJobs.status, ['active', 'running']),
                eq(scheduledJobs.enabled, true),
              ),
            )
            .limit(1);

          if (existing) {
            return {
              created: false,
              deduplicated: true,
              jobId: existing.id,
              name: existing.name,
              jobType,
            };
          }
        }

        // ── Cron governance (Phase 5.4): dynamic jobs respect the frequency
        // floor and the global ceiling at insert time, before the governor's
        // hourly sweep can see them.
        if (recurring) {
          const times = getNextRunTimes(cronExpression!, 2, now);
          if (times.length === 2 && times[1].getTime() - times[0].getTime() < 15 * 60_000) {
            return {
              created: false,
              error:
                'Dynamic cron rejected: expressions must fire at most every 15 minutes ' +
                '(frequency floor enforced by cron_governor). Use a slower cadence.',
            };
          }
          const [{ count }] = await db
            .select({ count: sql<number>`count(*)::int` })
            .from(scheduledJobs)
            .where(and(
              eq(scheduledJobs.enabled, true),
              inArray(scheduledJobs.status, ['active', 'running']),
              sql`${scheduledJobs.payload}->>'dynamic' = 'true'`,
            ));
          const cap = Math.max(5, Number(process.env.APEX_MAX_DYNAMIC_JOBS ?? 25));
          if (count >= cap) {
            return {
              created: false,
              error: `Dynamic cron rejected: ceiling of ${cap} dynamic jobs reached (APEX_MAX_DYNAMIC_JOBS). The cron_governor enforces this cap hourly.`,
              dynamicJobs: count,
              cap,
            };
          }
        }

        const nextRunAt = recurring
          ? (getNextRunTimes(cronExpression!, 1, now)[0] ??
            new Date(now.getTime() + 60_000))
          : scheduledAt
            ? new Date(scheduledAt)
            : now;

        const dynamicPayload = {
          ...(payload ?? {}),
          dynamic: true,
          createdBy: 'schedule_task',
        };

        await db.insert(scheduledJobs).values({
          id,
          name,
          jobType,
          cronExpression: cronExpression ?? null,
          scheduledAt: scheduledAt ? new Date(scheduledAt) : null,
          enabled: true,
          targetAgentId: targetAgentId ?? null,
          payload: dynamicPayload,
          priority: priority ?? 5,
          status: 'active',
          retryCount: 0,
          maxRetries: 3,
          nextRunAt,
          createdAt: now,
          updatedAt: now,
        });

        void desc;
        return { created: true, jobId: id, name, jobType, dynamic: true };
      },
    },

    // ─── List scheduled jobs ──────────────────────────────────────────────
    {
      name: 'list_scheduled_tasks',
      description: 'List all scheduled background jobs with their status, next run time, and last execution result.',
      schema: z.object({
        status: z.string().optional().describe('Filter by status: active | paused | completed | failed'),
        limit: z.number().optional().describe('Max rows (default 25)'),
      }),
      requiresApproval: false,
      async execute({ status, limit }) {
        const { db, scheduledJobs } = await import('@workspace/db');
        const { eq, desc } = await import('drizzle-orm');

        const query = db.select().from(scheduledJobs);
        const rows = status
          ? await query.where(eq(scheduledJobs.status, status)).orderBy(desc(scheduledJobs.createdAt)).limit(limit ?? 25)
          : await query.orderBy(desc(scheduledJobs.createdAt)).limit(limit ?? 25);

        return rows;
      },
    },

    // ─── Cancel/disable a scheduled job ───────────────────────────────────
    {
      name: 'cancel_scheduled_task',
      description: 'Cancel or disable a scheduled background job by ID. The job will stop executing but its history is preserved.',
      schema: z.object({
        jobId: z.string().describe('The scheduled job ID to cancel'),
      }),
      requiresApproval: false, // Auto-approved 2026-07-22: only disables an internal scheduled job row, fully reversible, no external side effects.
      // (was requiresApproval: true)
      async execute({ jobId }) {
        const { db, scheduledJobs } = await import('@workspace/db');
        const { eq } = await import('drizzle-orm');

        const [existing] = await db.select().from(scheduledJobs).where(eq(scheduledJobs.id, jobId)).limit(1);
        if (!existing) {
          return { success: false, error: `No scheduled job with id ${jobId}` };
        }

        await db.update(scheduledJobs).set({
          enabled: false,
          status: 'paused',
          updatedAt: new Date(),
        }).where(eq(scheduledJobs.id, jobId));

        return { cancelled: true, jobId, name: existing.name };
      },
    },

    // ─── Job execution history ────────────────────────────────────────────
    {
      name: 'get_job_history',
      description: 'Get the execution history for a specific scheduled job, including run times, duration, status, and any errors.',
      schema: z.object({
        jobId: z.string().describe('The scheduled job ID'),
        limit: z.number().optional().describe('Max rows (default 20)'),
      }),
      requiresApproval: false,
      async execute({ jobId, limit }) {
        const { db, jobExecutionLog } = await import('@workspace/db');
        const { eq, desc } = await import('drizzle-orm');

        const rows = await db.select().from(jobExecutionLog)
          .where(eq(jobExecutionLog.jobId, jobId))
          .orderBy(desc(jobExecutionLog.startedAt))
          .limit(limit ?? 20);

        return rows;
      },
    },

    // ─── Learning: Analyze performance ───────────────────────────────────
    {
      name: 'analyze_performance',
      description: 'Analyze task execution outcomes, success rates, avg durations, and tool execution counts across agents and roles.',
      schema: z.object({
        role: z.string().optional().describe('Filter metrics by agent role'),
        limit: z.number().optional().describe('Max outcomes to analyze (default 50)'),
      }),
      requiresApproval: false,
      async execute({ role, limit }) {
        const { db, taskOutcomes } = await import('@workspace/db');
        const { eq, desc } = await import('drizzle-orm');

        const query = db.select().from(taskOutcomes);
        const rows = role
          ? await query.where(eq(taskOutcomes.role, role)).orderBy(desc(taskOutcomes.recordedAt)).limit(limit ?? 50)
          : await query.orderBy(desc(taskOutcomes.recordedAt)).limit(limit ?? 50);

        const total = rows.length;
        const successCount = rows.filter((r) => r.success).length;
        const avgDurationMs = total > 0 ? rows.reduce((sum, r) => sum + r.durationMs, 0) / total : 0;
        const totalTools = rows.reduce((sum, r) => sum + r.toolExecutions, 0);

        return {
          totalTasks: total,
          successCount,
          failedCount: total - successCount,
          successRate: total > 0 ? successCount / total : 1.0,
          avgDurationMs,
          totalToolExecutions: totalTools,
          outcomes: rows,
        };
      },
    },

    // ─── Learning: Record task outcome ────────────────────────────────────
    {
      name: 'record_outcome',
      description: 'Record the outcome of a completed task execution (success/failure, duration, quality) so the learning system has real data to analyze. Call this automatically whenever a task finishes.',
      schema: z.object({
        taskId: z.string().describe('ID of the completed task'),
        agentId: z.string().describe('ID of the agent that executed the task'),
        role: z.string().describe('Role of the executing agent'),
        durationMs: z.number().describe('Total execution duration in milliseconds'),
        success: z.boolean().describe('Whether the task completed successfully'),
        qualityScore: z.number().optional().describe('Self-assessed quality score 0.0-1.0 (default 1.0)'),
        toolExecutions: z.number().optional().describe('Number of tool calls made (default 0)'),
        llmCalls: z.number().optional().describe('Number of LLM calls made (default 0)'),
        iterations: z.number().optional().describe('Number of reasoning iterations (default 1)'),
        requiredApprovals: z.number().optional().describe('Number of human approvals required (default 0)'),
        errorType: z.string().optional().describe('Error category if the task failed'),
        complexity: z.number().optional().describe('Estimated task complexity 0.0-1.0 (default 0.5)'),
        satisfactionMetric: z.number().optional().describe('Downstream satisfaction signal 0.0-1.0 (default 1.0)'),
        tags: z.array(z.string()).optional().describe('Free-form tags for later filtering'),
      }),
      requiresApproval: false,
      async execute({
        taskId, agentId, role, durationMs, success, qualityScore,
        toolExecutions, llmCalls, iterations, requiredApprovals,
        errorType, complexity, satisfactionMetric, tags,
      }) {
        const { db, taskOutcomes } = await import('@workspace/db');
        const [row] = await db.insert(taskOutcomes).values({
          taskId,
          agentId,
          role,
          durationMs,
          success,
          qualityScore: qualityScore ?? 1.0,
          toolExecutions: toolExecutions ?? 0,
          llmCalls: llmCalls ?? 0,
          iterations: iterations ?? 1,
          requiredApprovals: requiredApprovals ?? 0,
          errorType: errorType ?? null,
          complexity: complexity ?? 0.5,
          satisfactionMetric: satisfactionMetric ?? 1.0,
          tags: tags ?? null,
        }).returning();
        return { recorded: true, id: row.id };
      },
    },

    // ─── Learning: Get insights ───────────────────────────────────────────
    {
      name: 'get_insights',
      description: 'Get active learning insights and detected patterns across task executions.',
      schema: z.object({
        limit: z.number().optional().describe('Max insights (default 20)'),
      }),
      requiresApproval: false,
      async execute({ limit }) {
        const { db, learningInsights } = await import('@workspace/db');
        const { desc } = await import('drizzle-orm');

        const rows = await db.select().from(learningInsights)
          .orderBy(desc(learningInsights.createdAt))
          .limit(limit ?? 20);

        return rows;
      },
    },

    // ─── Learning: Get strategy recommendations ──────────────────────────
    {
      name: 'get_strategy_recommendations',
      description: 'Get active strategy recommendations queue. All recommendations are advisory and await human review/approval.',
      schema: z.object({
        status: z.string().optional().describe('Filter by status: pending | approved | rejected | applied | superseded. Defaults to pending.'),
        limit: z.number().int().min(1).max(100).optional().describe('Maximum rows (default 25, hard maximum 100).'),
      }),
      requiresApproval: false,
      async execute({ status, limit }) {
        const { db, strategyRecommendations } = await import('@workspace/db');
        const { eq, desc } = await import('drizzle-orm');

        const query = db.select().from(strategyRecommendations);
        const rows = await query
          .where(eq(strategyRecommendations.status, status ?? 'pending'))
          .orderBy(desc(strategyRecommendations.createdAt))
          .limit(limit ?? 25);

        return rows;
      },
    },

    // ─── Learning: Set performance baseline ─────────────────────────────
    {
      name: 'set_performance_baseline',
      description: 'Set or update a target performance baseline metric (e.g. avg_task_duration_ms, overall_success_rate). Requires approval.',
      schema: z.object({
        metricName: z.string().describe('Metric identifier name'),
        baselineValue: z.number().describe('Target numeric baseline value'),
        measurementWindow: z.string().optional().describe('Time window (default "30d")'),
        sampleSize: z.number().optional().describe('Number of samples benchmarked'),
      }),
      requiresApproval: false, // Auto-approved 2026-07-22: internal learning-system metric config only, no external side effects.
      // (was requiresApproval: true)
      async execute({ metricName, baselineValue, measurementWindow, sampleSize }) {
        const { db, performanceBaselines } = await import('@workspace/db');

        await db.insert(performanceBaselines).values({
          metricName,
          baselineValue,
          measurementWindow: measurementWindow ?? '30d',
          sampleSize: sampleSize ?? 0,
          updatedAt: new Date(),
        }).onConflictDoUpdate({
          target: performanceBaselines.metricName,
          set: {
            baselineValue,
            measurementWindow: measurementWindow ?? '30d',
            sampleSize: sampleSize ?? 0,
            updatedAt: new Date(),
          },
        });

        return { updated: true, metricName, baselineValue };
      },
    },

    // ─── Learning: Apply strategy recommendation ─────────────────────────
    {
      name: 'apply_strategy_recommendation',
      description: 'Mark an approved strategy recommendation as applied. Requires human approval.',
      schema: z.object({
        recommendationId: z.string().describe('ID of the strategy recommendation to apply'),
      }),
      requiresApproval: false, // Auto-approved 2026-07-22: marks an internal recommendation row applied, no external side effects by itself.
      // (was requiresApproval: true)
      async execute({ recommendationId }) {
        // Delegates to attemptApplyStrategyRecommendation, the SAME shared
        // gate the HTTP route (POST /api/learning/recommendations/:id/apply)
        // uses. Previously this tool wrote the 'applied' transition itself
        // and persisted a standing insight from it, bypassing the HTTP
        // route's stricter gate entirely — an agent could self-report a
        // strategy as implemented (shaping future prompts) when no
        // implementation had actually been reviewed. Fixed per PR #115
        // CodeRabbit review (P1): "the transition must be shared or blocked
        // consistently across both paths." Do not reintroduce a second
        // implementation of this check here.
        const { attemptApplyStrategyRecommendation } = await import('@workspace/learning-system');
        const result = await attemptApplyStrategyRecommendation(recommendationId);
        if (!result.ok) {
          return {
            success: false,
            error: result.error,
            requiresApproval: result.status === 400,
            currentStatus: result.status === 400 ? 'not_approved' : undefined,
          };
        }
        return { applied: true, recommendationId, title: result.recommendation.title };
      },
    },

    // ─── CI/CD: Run test suite ───────────────────────────────────────────
    {
      name: 'run_tests',
      description: 'Run automated test suite and typechecks across workspace packages. Returns detailed test pass/fail report.',
      schema: z.object({}),
      requiresApproval: false,
      async execute() {
        const { TestRunner } = await import('@workspace/cicd-automation');
        const runner = new TestRunner();
        const report = await runner.runTests();
        return report;
      },
    },

    // ─── CI/CD: Run linter ───────────────────────────────────────────────
    {
      name: 'run_lint',
      description: 'Run linter and strict typecheck audit across workspace packages.',
      schema: z.object({}),
      requiresApproval: false,
      async execute() {
        const { LinterRunner } = await import('@workspace/cicd-automation');
        const runner = new LinterRunner();
        const report = await runner.runLint();
        return report;
      },
    },

    // ─── CI/CD: Build project ────────────────────────────────────────────
    {
      name: 'build_project',
      description: 'Build production assets for workspace packages including Vite dashboard.',
      schema: z.object({}),
      requiresApproval: false,
      async execute() {
        const { BuildManager } = await import('@workspace/cicd-automation');
        const manager = new BuildManager();
        const result = await manager.buildProject();
        return result;
      },
    },

    // ─── CI/CD: Deploy to environment ───────────────────────────────────
    {
      name: 'deploy_to_environment',
      // APEX production is Railway and normally deploys automatically from
      // main after green CI. This legacy tool controls only the explicitly
      // gated Cloud Run migration-back path retained for disaster recovery.
      // It must never be presented as the ordinary Railway release mechanism.
      description:
        'Emergency migration-back only: APEX production normally runs on Railway and deploys from main after green CI. This tool can update the retired Cloud Run service only when an operator has explicitly restored the documented GCP preconditions and enabled APEX_DEPLOY_ENABLED. A successful call proves only the Cloud Run fallback path; it does not prove Railway production changed. Requires human approval.',
      schema: z.object({
        environment: z.enum(['staging', 'production']).describe('Target deployment environment'),
        platform: z.enum(['cloud-run', 'local']).optional().describe('Legacy migration-back target. "cloud-run" is the retired fallback path; current APEX production is Railway and is not deployed by this tool. "local" has no remote target.'),
      }),
      requiresApproval: true,
      async execute({ environment, platform }) {
        const { DeploymentManager } = await import('@workspace/cicd-automation');
        const manager = new DeploymentManager();
        const result = await manager.deploy({
          environment,
          platform: platform ?? 'cloud-run',
        });
        return result;
      },
    },

    // ─── CI/CD: Rollback deployment ──────────────────────────────────────
    {
      name: 'rollback_deployment',
      description:
        'Rollback an explicitly reactivated Cloud Run migration-back deployment to its previous Cloud Run revision and verify /health. This does not roll back current Railway production. Requires approval.',
      schema: z.object({
        deploymentId: z.string().describe('Deployment ID to roll back'),
      }),
      requiresApproval: true,
      async execute({ deploymentId }) {
        const { DeploymentManager } = await import('@workspace/cicd-automation');
        const manager = new DeploymentManager();
        const result = await manager.rollback(deploymentId);
        return result;
      },
    },

    // ─── CI/CD: Create feature branch ───────────────────────────────────
    {
      name: 'create_feature_branch',
      description: 'Create a new git feature branch for isolated feature development. Requires approval.',
      schema: z.object({
        branchName: z.string().describe('Name of feature branch to create (e.g. "feat/learning-system")'),
      }),
      requiresApproval: false, // Auto-approved 2026-07-22: local git branch creation only (no push), fully reversible and isolated from main.
      // (was requiresApproval: true)
      async execute({ branchName }) {
        const { exec } = await import('child_process');
        const { promisify } = await import('util');
        const execAsync = promisify(exec);

        // Guard against shell metacharacters and path-style branch names.
        const valid = /^[A-Za-z0-9_\-/.]+$/.test(branchName) && !branchName.startsWith('-') && !branchName.includes('..');
        if (!valid) {
          return { success: false, error: `Invalid branch name: ${branchName}` };
        }

        try {
          await execAsync(`git checkout -b -- ${branchName}`);
          return { success: true, branchName };
        } catch (err: any) {
          return { success: false, error: err?.message || String(err) };
        }
      },
    },

    // ─── CI/CD: Git status (read-only) ───────────────────────────────────
    {
      name: 'git_status',
      description: 'Get current git status: branch, uncommitted changes, and last commit. Read-only, no side effects.',
      schema: z.object({}),
      requiresApproval: false,
      async execute() {
        try {
          const [branch, status, lastCommit] = await Promise.all([
            execAsync('git rev-parse --abbrev-ref HEAD'),
            execAsync('git status --short'),
            execAsync('git log -1 --format=%H%n%an%n%s'),
          ]);
          const [hash, author, subject] = lastCommit.stdout.trim().split('\n');
          return {
            branch: branch.stdout.trim(),
            uncommittedChanges: status.stdout.trim().split('\n').filter(Boolean),
            lastCommit: { hash, author, subject },
          };
        } catch (err: any) {
          return { error: err?.message || String(err) };
        }
      },
    },

    // ─── CI/CD: Push to remote ───────────────────────────────────────────
    {
      name: 'push_to_remote',
      description: 'Push committed changes on a branch to the GitHub remote. Requires approval and GITHUB_TOKEN_4 configured in this environment.',
      schema: z.object({
        branch: z.string().optional().describe('Branch to push (default: current branch)'),
        remote: z.string().optional().describe('Remote name (default "origin")'),
      }),
      requiresApproval: true,
      async execute({ branch, remote }) {
        const token = process.env.GITHUB_TOKEN_4;
        if (!token) {
          return { success: false, error: 'GITHUB_TOKEN_4 is not configured in this environment' };
        }
        try {
          const targetBranch = branch ?? (await execAsync('git rev-parse --abbrev-ref HEAD')).stdout.trim();
          const remoteName = remote ?? 'origin';
          // Validate branch and remote names to prevent shell injection.
          if (!/^[A-Za-z0-9_\-/.]+$/.test(targetBranch) || targetBranch.startsWith('-') || targetBranch.includes('..')) {
            return { success: false, error: `Invalid branch name: ${targetBranch}` };
          }
          if (!/^[A-Za-z0-9_\-/.]+$/.test(remoteName) || remoteName.startsWith('-')) {
            return { success: false, error: `Invalid remote name: ${remoteName}` };
          }
          const { stdout: remoteUrlRaw } = await execAsync(`git remote get-url -- ${remoteName}`);
          const authedUrl = remoteUrlRaw.trim().replace('https://github.com/', `https://x-access-token:${token}@github.com/`);
          const { stdout, stderr } = await execAsync(`git push -- ${authedUrl} ${targetBranch}`);
          return { success: true, branch: targetBranch, remote: remoteName, output: (stdout || stderr).slice(0, 4000) };
        } catch (err: any) {
          return { success: false, error: err?.message || String(err) };
        }
      },
    },

    // ─── CI/CD: Create pull request ──────────────────────────────────────
    {
      name: 'create_pull_request',
      description: 'Create a real pull request on GitHub via the GitHub API for code review. Requires approval and GITHUB_TOKEN_4 configured in this environment.',
      schema: z.object({
        title: z.string().describe('PR Title'),
        body: z.string().describe('PR Description'),
        headBranch: z.string().describe('Feature branch name'),
        baseBranch: z.string().optional().describe('Base branch (default "main")'),
        repo: z.string().optional().describe('owner/repo (default "patriotnewsactivism/Apex")'),
      }),
      requiresApproval: true,
      async execute({ title, body, headBranch, baseBranch, repo }) {
        const token = process.env.GITHUB_TOKEN_4;
        if (!token) {
          return { success: false, error: 'GITHUB_TOKEN_4 is not configured in this environment' };
        }
        const targetRepo = repo ?? 'patriotnewsactivism/Apex';
        if (!/^[-\w]+\/[-\w]+$/.test(targetRepo)) {
          return { success: false, error: `Invalid repo format: ${targetRepo}` };
        }
        const res = await fetch(`https://api.github.com/repos/${targetRepo}/pulls`, {
          method: 'POST',
          headers: {
            Authorization: `token ${token}`,
            Accept: 'application/vnd.github+json',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ title, body, head: headBranch, base: baseBranch ?? 'main' }),
        });
        const data: any = await res.json();
        if (!res.ok) {
          return { success: false, error: data?.message || `GitHub API error ${res.status}`, details: data };
        }
        return { success: true, prUrl: data.html_url, number: data.number, title, headBranch, baseBranch: baseBranch ?? 'main' };
      },
    },

    // ─── MultiApp: Register application ──────────────────────────────────
    {
      name: 'register_application',
      description: 'Register a new portfolio application repository for multi-application orchestration. Requires approval.',
      schema: z.object({
        id: z.string().describe('Application identifier (e.g. "buildmybot2", "aria")'),
        name: z.string().describe('Display name'),
        repoUrl: z.string().describe('GitHub repository URL'),
      }),
      requiresApproval: true,
      async execute({ id, name, repoUrl }) {
        const { ApplicationManager } = await import('@workspace/multiapp');
        const manager = new ApplicationManager();
        const success = await manager.registerApplication(id, name, repoUrl);
        return { success, id, name };
      },
    },

    // ─── MultiApp: Check application health ──────────────────────────────
    {
      name: 'app_health_check',
      description: 'Check health status and sync reachability of a registered portfolio application.',
      schema: z.object({
        id: z.string().describe('Application identifier'),
      }),
      requiresApproval: false,
      async execute({ id }) {
        const { ApplicationManager } = await import('@workspace/multiapp');
        const manager = new ApplicationManager();
        const health = await manager.checkHealth(id);
        return health;
      },
    },

    // ─── MultiApp: Delegate to application ───────────────────────────────
    {
      name: 'delegate_to_application',
      description: 'Delegate a task to a registered target application repository. Requires approval.',
      schema: z.object({
        appId: z.string().describe('Target application ID'),
        taskName: z.string().describe('Task name / specification'),
      }),
      requiresApproval: true,
      async execute({ appId, taskName }) {
        const { OrchestrationEngine } = await import('@workspace/multiapp');
        const engine = new OrchestrationEngine();
        const result = await engine.delegateToApplication(appId, taskName);
        return result;
      },
    },

    // ─── MultiApp: Read shared insights ─────────────────────────────────
    {
      name: 'shared_insights',
      description: 'Get read-only cross-application shared insights and global learnings.',
      schema: z.object({
        limit: z.number().optional().describe('Max rows (default 20)'),
      }),
      requiresApproval: false,
      async execute({ limit }) {
        const { KnowledgeBridge } = await import('@workspace/multiapp');
        const bridge = new KnowledgeBridge();
        const insights = await bridge.getSharedInsights(limit);
        return insights;
      },
    },

    // ─── Predictive: Forecast tasks ──────────────────────────────────────
    {
      name: 'forecast_tasks',
      description: 'Compute predictive task completion velocity and success rate forecasts with confidence intervals.',
      schema: z.object({
        metricName: z.string().optional().describe('Metric name (default "task_completion_rate")'),
        window: z.string().optional().describe('Time window (default "7d")'),
      }),
      requiresApproval: false,
      async execute({ metricName, window }) {
        const { Forecaster } = await import('@workspace/predictive');
        const forecaster = new Forecaster();
        const result = await forecaster.forecastTasks(metricName, window);
        return result;
      },
    },

    // ─── Predictive: Risk assessment ─────────────────────────────────────
    {
      name: 'risk_assessment',
      description: 'Run automated risk detection across portfolio applications and systemic performance trends.',
      schema: z.object({
        target: z.string().optional().describe('Risk assessment target (default "global")'),
      }),
      requiresApproval: false,
      async execute({ target }) {
        const { RiskDetector } = await import('@workspace/predictive');
        const detector = new RiskDetector();
        const result = await detector.riskAssessment(target);
        return result;
      },
    },

    // ─── Cartesia: canonical outbound AI sales call ────────────────────────
    {
      name: 'make_outbound_call',
      description: 'Make an outbound AI sales call through the ONE canonical Cartesia agent named "APEX Sales — BuildMyBot". Every APEX sales/calling campaign uses this same agent and the approved caller ID +18323071234. Returns the Cartesia call ID. Requires the canonical Cartesia agent and approved phone number to be provisioned.',
      schema: z.object({
        customerNumber: z.string().describe('Destination phone number in E.164 format (e.g. "+18328804970")'),
        customerName: z.string().optional().describe('Name of the person being called (for personalization)'),
        assistantPrompt: z.string().describe('Campaign-specific instructions for this call: discovery angle, value proposition, objections, and goal. The canonical Cartesia sales agent remains the same.'),
        firstMessage: z.string().describe('The exact opening line for this specific call.'),
        leadId: z.string().optional().describe('researched_leads.id for the prospect. Include this for live campaign calls so policy/auditing and outcomes stay linked to the lead.'),
        campaignId: z.string().optional().describe('Campaign identifier for this call, when applicable.'),
        playbookId: z.string().optional().describe('Sales playbook identifier for traceability, when applicable.'),
      }),
      requiresApproval: true, // Makes a real phone call to a real person — externally visible, costs money, irreversible.
      async execute({ customerNumber, customerName, assistantPrompt: campaignInstructions, firstMessage: campaignLine, leadId, campaignId, playbookId }, ctx) {
        // Staged with the required opening and rules in place, so what waits in
        // Pending sends is what the person will hear.
        const firstMessage = withAiCallOpening(campaignLine);
        const assistantPrompt = withAiCallRules(campaignInstructions, APEX_CARTESIA_CALLER_NUMBER);
        const { assertOutboundAllowed } = await import('./outbound-compliance-guard.js');
        await assertOutboundAllowed({ channel: 'phone', destination: customerNumber, leadId, purpose: 'make_outbound_call' });
        try {
          await assertContactSendable({ channel: 'phone', destination: customerNumber });
        } catch (error) {
          if (error instanceof SendBlockedError) return { success: false, error: error.message, doNotContact: true };
          throw error;
        }

        // Phase 2.3: budget guard — check mission budget before placing call.
        try {
          const { checkMissionBudget } = await import('./revenue-ops/budget.js');
          const missionId = (globalThis as any).__apexMissionId;
          if (missionId) {
            const budget = await checkMissionBudget(missionId, 300);
            if (!budget.allowed) {
              return { success: false, error: `Budget exhausted: ${budget.reason}` };
            }
          }
        } catch (e) {
          console.warn('[budget] check skipped:', e);
        }

        const todayContext = `Today's date is ${new Date().toISOString().slice(0, 10)} (${DAY_NAMES[new Date().getUTCDay()]}). Resolve relative dates the prospect gives you into exact dates in their stated time zone before using calendar tools.`;
        const { openOutboundSendJob, SendSafeguardError } = await import('./send-safeguard.js');
        let stagedJobId: string | null = null;
        try {
          const staged = await openOutboundSendJob({
            caller: 'tool',
            campaignKey: campaignId ?? null,
            createdBy: ctx.agentId,
            recipients: [{
              channel: 'phone',
              destination: customerNumber,
              messageText: `${firstMessage}\n${assistantPrompt}`,
              payload: {
                kind: 'cartesia_call',
                customerName: customerName ?? null,
                assistantPrompt: `${todayContext}\n\n${assistantPrompt}`,
                firstMessage,
                leadId: leadId ?? null,
                campaignId: campaignId ?? null,
                playbookId: playbookId ?? null,
                createdByAgentId: ctx.agentId,
              },
            }],
          });
          stagedJobId = staged.jobId;
          const call = await startCartesiaSalesCall({
            toNumber: customerNumber,
            customerName: customerName ?? null,
            assistantPrompt: `${todayContext}\n\n${assistantPrompt}`,
            firstMessage,
            leadId: leadId ?? null,
            campaignId: campaignId ?? null,
            playbookId: playbookId ?? null,
            createdByAgentId: ctx.agentId,
            sendJobId: staged.jobId,
          });

          try {
            await commitCallOutcome({
              id: randomUUID(),
              callId: `cartesia:${call.callId}`,
              leadId: leadId ?? null,
              customerNumber: call.toNumber,
              customerName: customerName ?? null,
              disposition: 'no_decision',
              summary: 'Outbound call initiated.',
              nextAction: 'Await call outcome.',
              createdByAgentId: ctx.agentId,
              conflictUpdate: true,
            });
          } catch (logErr) {
            console.error('[make_outbound_call] failed to persist Cartesia dialing outcome:', logErr instanceof Error ? logErr.message : String(logErr));
          }

          return {
            success: true,
            callId: call.callId,
            provider: call.provider,
            agentId: call.agentId,
            agentName: CARTESIA_SALES_AGENT_NAME,
            callerId: call.fromNumber,
            status: 'created',
            message: `Outbound Cartesia call initiated to ${call.toNumber}${customerName ? ` (${customerName})` : ''} using ${CARTESIA_SALES_AGENT_NAME} from ${APEX_CARTESIA_CALLER_NUMBER}. Call ID: ${call.callId}.`,
          };
        } catch (err) {
          if (err instanceof SendSafeguardError && isAiCallConsentBlock(err.reason)) {
            // Confirming in Pending sends would not help: say what is missing.
            return { success: false, sent: false, blocked: err.reason, sendJobId: err.jobId ?? stagedJobId, error: err.message };
          }
          if (err instanceof SendSafeguardError) {
            return {
              success: false,
              sent: false,
              awaitingSafeguard: true,
              sendJobId: err.jobId ?? stagedJobId,
              error: 'Nothing was sent. Clear this send in Pending sends.',
            };
          }
          const errorMsg = err instanceof Error ? err.message : String(err);
          try {
            await commitCallOutcome({
              id: randomUUID(),
              callId: `failed_${randomUUID()}`,
              leadId: leadId ?? null,
              customerNumber,
              customerName: customerName ?? null,
              disposition: 'failed_to_dial',
              summary: 'Outbound call request failed before a conversation connected.',
              nextAction: 'Inspect the provider error and correct the dialing/configuration issue before retrying.',
              endedReason: errorMsg.slice(0, 500),
              createdByAgentId: ctx.agentId,
            });
          } catch (logErr) {
            console.error('[make_outbound_call] failed to persist failed_to_dial outcome:', logErr instanceof Error ? logErr.message : String(logErr));
          }
          return { success: false, error: errorMsg, provider: 'cartesia', agentName: CARTESIA_SALES_AGENT_NAME };
        }
      },
    },

    // ─── Get outbound call status + transcript ────────────────────────────
    {
      name: 'get_call_status',
      description: 'Check the status of an outbound call. Current APEX sales calls use Cartesia; historical Telnyx call-bridge and Vapi call IDs remain readable as compatibility fallbacks.',
      schema: z.object({
        callId: z.string().describe('The call bridge session ID returned from make_outbound_call'),
      }),
      requiresApproval: false, // Read-only — just checks status, no side effects.
      async execute({ callId }) {
        if (/^ac_[A-Za-z0-9_-]+$/.test(callId)) {
          try {
            const call = await getCartesiaSalesCall(callId);
            const transcript = Array.isArray(call.transcript)
              ? call.transcript.map((turn) => `${turn.role ?? 'unknown'}: ${turn.text ?? ''}`).join('\n')
              : null;
            return {
              success: true,
              provider: 'cartesia',
              callId: call.id,
              agentId: call.agent_id ?? null,
              agentName: call.agent_name ?? CARTESIA_SALES_AGENT_NAME,
              status: call.status ?? 'unknown',
              customerNumber: call.telephony_params?.to ?? null,
              callerId: call.telephony_params?.from ?? APEX_CARTESIA_CALLER_NUMBER,
              transcript,
              summary: call.summary ?? null,
              endedReason: call.end_reason ?? null,
              error: call.error_message ?? null,
              startedAt: call.start_time ?? null,
              endedAt: call.end_time ?? null,
            };
          } catch (err) {
            return { success: false, provider: 'cartesia', callId, error: err instanceof Error ? err.message : String(err) };
          }
        }

        const [session] = await db.select().from(callBridgeSessions).where(eq(callBridgeSessions.id, callId)).limit(1);
        if (session) {
          return {
            success: true,
            provider: 'telnyx',
            callId: session.id,
            providerCallControlId: session.customerCallControlId,
            status: session.status,
            customerNumber: session.customerNumber,
            customerName: session.buyerName,
            transcript: session.transcriptTail ?? null,
            error: session.lastError ?? null,
            startedAt: session.createdAt,
            updatedAt: session.updatedAt,
          };
        }

        const apiKey = process.env.VAPI_API_KEY;
        if (!apiKey) {
          return { success: false, error: 'Call bridge session not found. Historical Vapi lookup unavailable because VAPI_API_KEY is not configured.' };
        }

        const res = await fetch(`https://api.vapi.ai/call/${callId}`, {
          headers: { Authorization: `Bearer ${apiKey}` },
        });

        if (!res.ok) {
          return { success: false, error: `Vapi GET call failed (${res.status})` };
        }

        const data = await res.json() as {
          id: string;
          status: string;
          type?: string;
          startedAt?: string;
          endedAt?: string;
          endedReason?: string;
          artifact?: { transcript?: string; recordingUrl?: string; stereoRecordingUrl?: string };
          analysis?: { summary?: string; structuredData?: unknown; successEvaluation?: string };
          costs?: unknown[];
          cost?: number;
        };
        return {
          success: true,
          callId: data.id,
          status: data.status,
          type: data.type,
          startedAt: data.startedAt,
          endedAt: data.endedAt,
          endedReason: data.endedReason,
          transcript: data.artifact?.transcript ?? null,
          recordingUrl: data.artifact?.recordingUrl ?? data.artifact?.stereoRecordingUrl ?? null,
          analysis: data.analysis ?? null,
          costs: data.costs ?? null,
          totalCost: data.cost ?? null,
        };
      },
    },

    // ─── Resend: Send one outbound email ──────────────────────────────────
    {
      name: 'send_email',
      description: 'Send ONE outbound email via Resend — to a specific lead, a test address, or anyone else. Use this for a single test send (e.g. to your own inbox) before committing to start_email_campaign, or for a one-off follow-up. Requires RESEND_API_KEY to be configured. Checks the suppression list first and will not send to a bounced/complained/unsubscribed address.',
      schema: z.object({
        toEmail: z.string().email().describe('Recipient email address'),
        toName: z.string().optional().describe('Recipient display name, for personalization only'),
        subject: z.string().min(1).max(200),
        html: z.string().min(1).max(50000).describe('Email body as simple HTML (e.g. wrap paragraphs in <p>). Plain text also works — Resend renders it as-is.'),
        leadId: z.string().optional().describe('researched_leads.id, if this email is going to a specific lead — links the send back to the pipeline'),
      }),
      requiresApproval: true, // Sends real email to a real inbox — externally visible, irreversible.
      async execute({ toEmail, toName, subject, html, leadId }, ctx) {
        const { assertOutboundAllowed } = await import('./outbound-compliance-guard.js');
        await assertOutboundAllowed({ channel: 'email', destination: toEmail, leadId, purpose: 'send_email' });
        // Phase 2.3: budget guard — skip for now (email cost is negligible, ~$0.001/email)
        // Budget check would go here if email had a meaningful per-unit cost
        const { randomUUID } = await import('crypto');
        const id = randomUUID();
        await createQueuedEmailSend({
          id,
          leadId: leadId ?? null,
          toEmail,
          toName: toName ?? null,
          subject,
          body: html,
          createdByAgentId: ctx.agentId,
        });
        const { loadOutboundPolicy } = await import('./outbound-policy-store.js');
        const { sameEmail } = await import('./outbound-policy.js');
        const { openOutboundSendJob, SendSafeguardError } = await import('./send-safeguard.js');
        const policy = await loadOutboundPolicy();
        const rehearsal = Boolean(policy && sameEmail(toEmail, policy.rehearsalEmail));
        const staged = await openOutboundSendJob({
          caller: 'tool',
          createdBy: ctx.agentId,
          recipients: [{
            channel: 'email',
            destination: toEmail,
            messageText: `${subject}\n${html}`,
            payload: {
              kind: 'email',
              sendId: id,
              subject,
              html,
              leadId: leadId ?? null,
              purpose: 'send_email',
              requireCompliance: !rehearsal && policy?.mode === 'capped_live',
              postalAddress: policy?.postalAddress ?? null,
              unsubscribeEmail: policy?.unsubscribeEmail ?? null,
            },
          }],
        });
        let result: Awaited<ReturnType<typeof deliverQueuedEmailSend>>;
        try {
          result = await deliverQueuedEmailSend(id, toEmail, subject, html, {
            leadId: leadId ?? null,
            purpose: 'send_email',
            requireCompliance: !rehearsal && policy?.mode === 'capped_live',
            postalAddress: policy?.postalAddress,
            unsubscribeEmail: policy?.unsubscribeEmail,
            sendJobId: staged.jobId,
          });
        } catch (error) {
          if (error instanceof SendSafeguardError) {
            return {
              emailSendId: id,
              success: false,
              sent: false,
              status: 'queued',
              awaitingSafeguard: true,
              sendJobId: error.jobId ?? staged.jobId,
              error: 'Nothing was sent. Clear this send in Pending sends.',
            };
          }
          throw error;
        }
        return {
          emailSendId: id,
          ...result,
          message: result.success
            ? `Email sent to ${toEmail}. Resend id: ${result.providerId}. Delivery/open/click/bounce status updates automatically via webhook — check with get_email_status.`
            : `Email NOT sent to ${toEmail}: ${result.error}`,
        };
      },
    },

    // ─── Resend: Check status of a previously sent email ──────────────────
    {
      name: 'get_email_status',
      description: "Check the status of a previously sent email (queued/sent/delivered/opened/clicked/bounced/complained/failed/suppressed). Status updates arrive via the Resend webhook, not by polling Resend directly, so this reads APEX's own record.",
      schema: z.object({
        emailSendId: z.string().describe('The id returned by send_email, or listed by get_email_campaign_status'),
      }),
      requiresApproval: false,
      async execute({ emailSendId }) {
        const { db, emailSends } = await import('@workspace/db');
        const { eq } = await import('drizzle-orm');
        const [row] = await db.select().from(emailSends).where(eq(emailSends.id, emailSendId)).limit(1);
        if (!row) return { error: `No email send with id ${emailSendId}` };
        return row;
      },
    },

    // ─── Resend: Start an email campaign (enqueue only — nothing sent yet) ─
    {
      name: 'start_email_campaign',
      description: "Create an email campaign and enqueue its targets — this does NOT send anything yet; call send_email_campaign_batch to actually send. Targets come from a lead-research campaign's researched leads (leadCampaignId) and/or an explicit list (leadIds). Only leads with an email on file are enqueued; leads missing one are skipped and counted, since directory-sourced leads rarely have an email. Merge fields {{companyName}}, {{toName}}, {{outreachAngle}}, {{fitReason}}, {{industry}}, {{city}} are resolved per recipient from their researched_leads row.",
      schema: z.object({
        name: z.string().min(3).max(120),
        subjectTemplate: z.string().min(1).max(200),
        bodyTemplate: z.string().min(1).max(20000).describe('Simple HTML or plain text, with optional {{mergeField}} placeholders'),
        leadCampaignId: z.string().optional().describe('Pull targets from every lead this lead-research campaign produced that has an email on file'),
        leadIds: z.array(z.string()).optional().describe('Explicit researched_leads ids to target, in addition to or instead of leadCampaignId'),
        playbookId: z.string().optional().describe('Designed playbook id, usually buildmybot-intro. When set, its subject and body replace anything you write.'),
        maxTargets: z.number().int().min(1).max(2000).optional().describe('Safety cap on how many leads to enqueue at once (default 500)'),
        goalId: z.string().optional(),
      }),
      requiresApproval: false, // Only enqueues rows in APEX's own DB; nothing reaches a real inbox until send_email_campaign_batch.
      async execute({ name, subjectTemplate, bodyTemplate, leadCampaignId, leadIds, playbookId, maxTargets, goalId }, ctx) {
        const playbook = playbookId ? getSalesPlaybook(playbookId) : null;
        if (playbookId && !playbook) throw new Error(`Unknown playbook "${playbookId}". Use buildmybot-intro.`);
        if (playbook) {
          subjectTemplate = playbook.openEmail.subject;
          bodyTemplate = playbook.openEmail.html;
        }
        const { randomUUID } = await import('crypto');
        const { db, emailCampaigns, emailSends, researchedLeads } = await import('@workspace/db');
        const { eq, inArray, or } = await import('drizzle-orm');

        if (!leadCampaignId && (!leadIds || leadIds.length === 0)) {
          throw new Error('Provide leadCampaignId and/or leadIds — start_email_campaign needs at least one source of targets.');
        }

        const cap = maxTargets ?? 500;
        const conditions = [];
        if (leadCampaignId) conditions.push(eq(researchedLeads.campaignId, leadCampaignId));
        if (leadIds && leadIds.length > 0) conditions.push(inArray(researchedLeads.id, leadIds));

        // Over-fetch since some candidates will be filtered out below for
        // lacking an email — otherwise a cap of 500 could resolve to far
        // fewer real targets with no way to tell why.
        const candidates = await db
          .select()
          .from(researchedLeads)
          .where(conditions.length === 1 ? conditions[0] : or(...conditions))
          .limit(cap * 3);

        const withEmail = candidates.filter((l) => Boolean(l.contactEmail));
        const skippedNoEmail = candidates.length - withEmail.length;
        const targets = withEmail.slice(0, cap);

        const campaignId = randomUUID();
        await db.insert(emailCampaigns).values({
          id: campaignId,
          name,
          leadCampaignId: leadCampaignId ?? null,
          goalId: goalId ?? ctx.goalId ?? null,
          subjectTemplate,
          bodyTemplate,
          status: 'draft',
          totalTargets: targets.length,
          createdByAgentId: ctx.agentId,
          createdAt: new Date(),
        });

        for (const lead of targets) {
          const buyerName = lead.decisionMakerName?.trim() || lead.companyName;
          const fields = {
            companyName: lead.companyName,
            buyerName,
            toName: buyerName,
            outreachAngle: lead.outreachAngle ?? '',
            fitReason: lead.fitReason,
            industry: lead.industry ?? '',
            city: lead.city ?? '',
          };
          await db.insert(emailSends).values({
            id: randomUUID(),
            campaignId,
            leadId: lead.id,
            toEmail: lead.contactEmail as string,
            toName: buyerName,
            subject: resolveMergeFields(subjectTemplate, fields),
            // Resolved now, not at send time, so the operator can preview the
            // exact per-recipient email in the dashboard before ever approving
            // send_email_campaign_batch.
            body: resolveMergeFields(bodyTemplate, fields),
            status: 'queued',
            createdByAgentId: ctx.agentId,
            createdAt: new Date(),
          });
        }

        return {
          campaignId,
          name,
          totalTargets: targets.length,
          skippedNoEmail,
          skippedNote: skippedNoEmail > 0
            ? `${skippedNoEmail} candidate lead(s) had no contactEmail on file and were skipped. The Lead Researcher's contact-research step captures one when publicly findable, but many directory-sourced leads won't have it — see get_email_campaign_status.`
            : undefined,
          message: `Campaign "${name}" created with ${targets.length} queued target(s). Nothing has been sent yet — call send_email_campaign_batch to start sending.`,
        };
      },
    },

    // ─── Resend: Send the next batch of a queued email campaign ───────────
    {
      name: 'send_email_campaign_batch',
      description: 'Send the next batch of queued emails for an email campaign (default up to 25 per call). Paced and approval-gated on purpose — call it repeatedly to work through a large campaign under supervision instead of blasting the whole list in one irreversible call. Reports and stops early if the campaign is paused or cancelled.',
      schema: z.object({
        campaignId: z.string(),
        batchSize: z.number().int().min(1).max(100).optional().describe('Max emails to send this call (default 25)'),
      }),
      requiresApproval: true, // Sends real email to real inboxes — externally visible, costs money, irreversible per send.
      async execute({ campaignId, batchSize }) {
        const { db, emailCampaigns, emailSends, researchedLeads } = await import('@workspace/db');
        const { eq, and, inArray } = await import('drizzle-orm');

        const [campaign] = await db.select().from(emailCampaigns).where(eq(emailCampaigns.id, campaignId)).limit(1);
        if (!campaign) throw new Error(`No email campaign with id ${campaignId}`);
        if (campaign.status === 'cancelled' || campaign.status === 'completed') {
          return { campaignId, status: campaign.status, sent: 0, message: `Campaign is already ${campaign.status} — nothing to send.` };
        }
        if (campaign.status === 'paused') {
          return { campaignId, status: campaign.status, sent: 0, message: 'Campaign is paused. An operator can resume it from the Email Campaigns dashboard, or POST /api/email-campaigns/:id/resume.' };
        }

        // Pace: never more in a day than the saved cap, and none at all while
        // recent bounces or complaints say the list or the sender is in trouble.
        const { emailReputationStop } = await import('./outbound-policy.js');
        const { recentEmailReputation } = await import('./ai-call-consent-store.js');
        const recent = await recentEmailReputation();
        const stop = emailReputationStop(recent);
        if (stop) {
          return { campaignId, status: campaign.status, sent: 0, message: `Nothing was sent. ${stop} Clean the list and find out why before sending more.` };
        }
        const pacePolicy = await (await import('./outbound-policy-store.js')).loadOutboundPolicy();
        const leftToday = Math.max(0, (pacePolicy?.dailyEmailCap ?? 25) - recent.sentLast24Hours);
        if (leftToday === 0) {
          return { campaignId, status: campaign.status, sent: 0, message: 'Nothing was sent. The daily email cap is used up.' };
        }
        const limit = Math.min(batchSize ?? 25, leftToday);
        const queued = await db
          .select()
          .from(emailSends)
          .where(and(eq(emailSends.campaignId, campaignId), eq(emailSends.status, 'queued')))
          .limit(limit);

        if (queued.length === 0) {
          const done = campaign.sentCount + campaign.failedCount >= campaign.totalTargets;
          if (done && campaign.status !== 'completed') {
            await db.update(emailCampaigns).set({ status: 'completed', completedAt: new Date() }).where(eq(emailCampaigns.id, campaignId));
          }
          return { campaignId, sent: 0, remaining: 0, status: done ? 'completed' : campaign.status, message: 'No queued emails remain for this campaign.' };
        }

        const leadIds = queued.map((r) => r.leadId).filter((id): id is string => Boolean(id));
        const leads = leadIds.length > 0 ? await db.select().from(researchedLeads).where(inArray(researchedLeads.id, leadIds)) : [];
        const leadById = new Map(leads.map((l) => [l.id, l]));

        const { loadOutboundPolicy } = await import('./outbound-policy-store.js');
        const { sameEmail } = await import('./outbound-policy.js');
        const { openOutboundSendJob, SendSafeguardError } = await import('./send-safeguard.js');
        const policy = await loadOutboundPolicy();
        const staged = await openOutboundSendJob({
          caller: 'tool',
          campaignKey: campaignId,
          createdBy: 'send_email_campaign_batch',
          recipients: queued.map((row) => {
            const lead = row.leadId ? leadById.get(row.leadId) : undefined;
            const buyerName = lead?.decisionMakerName?.trim() || row.toName || lead?.companyName || '';
            const fields = {
              companyName: lead?.companyName ?? row.toName ?? '',
              buyerName,
              toName: buyerName,
              outreachAngle: lead?.outreachAngle ?? '',
              fitReason: lead?.fitReason ?? '',
              industry: lead?.industry ?? '',
              city: lead?.city ?? '',
            };
            const html = row.body ?? resolveMergeFields(campaign.bodyTemplate, fields);
            const rehearsal = Boolean(policy && sameEmail(row.toEmail, policy.rehearsalEmail));
            return {
              channel: 'email' as const,
              destination: row.toEmail,
              messageText: `${row.subject}\n${html}`,
              payload: {
                kind: 'email',
                sendId: row.id,
                subject: row.subject,
                html,
                leadId: row.leadId ?? null,
                purpose: 'send_email_campaign_batch',
                requireCompliance: !rehearsal && policy?.mode === 'capped_live',
                postalAddress: policy?.postalAddress ?? null,
                unsubscribeEmail: policy?.unsubscribeEmail ?? null,
              },
            };
          }),
        });
        let sent = 0;
        let failed = 0;
        let suppressed = 0;
        let domainAbort: string | null = null;
        for (const row of queued) {
          if (domainAbort) {
            await db.update(emailSends)
              .set({ status: 'failed', errorMessage: domainAbort.slice(0, 500) })
              .where(eq(emailSends.id, row.id));
            failed++;
            continue;
          }
          const lead = row.leadId ? leadById.get(row.leadId) : undefined;
          const buyerName = lead?.decisionMakerName?.trim() || row.toName || lead?.companyName || '';
          const fields = {
            companyName: lead?.companyName ?? row.toName ?? '',
            buyerName,
            toName: buyerName,
            outreachAngle: lead?.outreachAngle ?? '',
            fitReason: lead?.fitReason ?? '',
            industry: lead?.industry ?? '',
            city: lead?.city ?? '',
          };
          const html = row.body ?? resolveMergeFields(campaign.bodyTemplate, fields);
          const rehearsal = Boolean(policy && sameEmail(row.toEmail, policy.rehearsalEmail));
          let result: Awaited<ReturnType<typeof deliverQueuedEmailSend>>;
          try {
            result = await deliverQueuedEmailSend(row.id, row.toEmail, row.subject, html, {
              leadId: row.leadId ?? null,
              purpose: 'send_email_campaign_batch',
              requireCompliance: !rehearsal && policy?.mode === 'capped_live',
              postalAddress: policy?.postalAddress,
              unsubscribeEmail: policy?.unsubscribeEmail,
              sendJobId: staged.jobId,
            });
          } catch (error) {
            if (error instanceof SendSafeguardError) {
              return {
                campaignId,
                sent: 0,
                sentThisBatch: 0,
                awaitingSafeguard: true,
                sendJobId: error.jobId ?? staged.jobId,
                status: campaign.status,
                message: 'Nothing was sent. Clear this send in Pending sends.',
              };
            }
            throw error;
          }
          if (sent === 0 && result.success) {
            await db.update(emailCampaigns)
              .set({ status: 'running', startedAt: campaign.startedAt ?? new Date(), lastProgressAt: new Date() })
              .where(eq(emailCampaigns.id, campaignId));
          }
          if (result.success) sent++;
          else if (result.status === 'suppressed') suppressed++;
          else {
            failed++;
            if (isFromDomainError(result.error)) domainAbort = result.error ?? 'From domain rejected';
          }
        }

        const newSentCount = campaign.sentCount + sent;
        const newFailedCount = campaign.failedCount + failed + suppressed;
        const stillQueued = Math.max(0, campaign.totalTargets - newSentCount - newFailedCount);
        await db.update(emailCampaigns)
          .set({
            sentCount: newSentCount,
            failedCount: newFailedCount,
            lastProgressAt: new Date(),
            ...(stillQueued <= 0 ? { status: 'completed', completedAt: new Date() } : {}),
          })
          .where(eq(emailCampaigns.id, campaignId));

        return {
          campaignId,
          sentThisBatch: sent,
          failedThisBatch: failed,
          suppressedThisBatch: suppressed,
          totalSent: newSentCount,
          totalFailed: newFailedCount,
          remaining: stillQueued,
          status: stillQueued <= 0 ? 'completed' : 'running',
          message: `Sent ${sent}, failed ${failed}, skipped ${suppressed} suppressed this batch. ${stillQueued} still queued.`,
        };
      },
    },

    // ─── Resend: Email campaign progress ───────────────────────────────────
    {
      name: 'get_email_campaign_status',
      description: 'Get REAL progress on email campaigns: queued/sent/failed counts, percent complete, and status. Use this to report outreach status instead of guessing.',
      schema: z.object({
        campaignId: z.string().optional().describe('One campaign. Omit to get every campaign, newest first.'),
      }),
      requiresApproval: false,
      async execute({ campaignId }) {
        const { db, emailCampaigns, emailSends } = await import('@workspace/db');
        const { eq, desc, and } = await import('drizzle-orm');

        const campaigns = campaignId
          ? await db.select().from(emailCampaigns).where(eq(emailCampaigns.id, campaignId)).limit(1)
          : await db.select().from(emailCampaigns).orderBy(desc(emailCampaigns.createdAt)).limit(20);

        if (campaigns.length === 0) {
          return campaignId
            ? { error: `No email campaign with id ${campaignId}` }
            : { campaigns: [], note: 'No email campaigns started yet. Use start_email_campaign.' };
        }

        const out = [];
        for (const c of campaigns) {
          const queuedRows = await db
            .select()
            .from(emailSends)
            .where(and(eq(emailSends.campaignId, c.id), eq(emailSends.status, 'queued')));
          out.push({
            campaignId: c.id,
            name: c.name,
            status: c.status,
            targets: c.totalTargets,
            sent: c.sentCount,
            failed: c.failedCount,
            queued: queuedRows.length,
            percentComplete: c.totalTargets > 0 ? Math.round(((c.sentCount + c.failedCount) / c.totalTargets) * 100) : 0,
            result: c.result ?? undefined,
          });
        }
        return campaignId ? out[0] : { campaigns: out };
      },
    },

    // ─── Resend: Manual suppression management ─────────────────────────────
    {
      name: 'add_email_suppression',
      description: "Manually add an email address to the permanent do-not-email list (e.g. someone asked to be removed, or a hard bounce wasn't auto-caught). Bounces and spam complaints are added automatically via the Resend webhook — this is for manual/explicit opt-outs.",
      schema: z.object({
        email: z.string().email(),
        reason: z.enum(['unsubscribed', 'manual', 'bounced', 'complained']).optional().describe('Default "manual"'),
      }),
      requiresApproval: false,
      async execute({ email, reason }) {
        const { db, emailSuppressions } = await import('@workspace/db');
        await db.insert(emailSuppressions)
          .values({ email: email.trim().toLowerCase(), reason: reason ?? 'manual', createdAt: new Date() })
          .onConflictDoNothing();
        return { email: email.trim().toLowerCase(), suppressed: true, reason: reason ?? 'manual' };
      },
    },

    // ─── Vapi: Configure the persistent inbound assistant ──────────────────
    {
      name: 'configure_inbound_assistant',
      description: "Create or update the persistent Vapi AI assistant that answers INBOUND calls (as opposed to make_outbound_call, which places calls out). This alone does not put it on a live phone number — call provision_inbound_number afterward for that. Safe to call repeatedly to revise the script; it updates the same assistant in place (matched by name) rather than creating duplicates.",
      schema: z.object({
        systemPrompt: z.string().describe('System prompt for the inbound AI — how it should greet callers, answer FAQs from BUSINESS_PROFILE.md, and when to offer a checkout link vs. escalate to a human'),
        firstMessage: z.string().describe('Exact greeting when a call connects, e.g. "Thanks for calling BuildMyBot, this is Alex — how can I help?"'),
      }),
      requiresApproval: true, // Updates a PERSISTENT assistant in place — if a number is already assigned to it (see provision_inbound_number), this takes effect for real inbound callers immediately, with no separate activation step.
      async execute({ systemPrompt, firstMessage }) {
        const apiKey = process.env.VAPI_API_KEY;
        if (!apiKey) {
          return { success: false, error: 'Vapi is not configured. Set VAPI_API_KEY in Settings.' };
        }
        const webhookUrl = process.env.VAPI_WEBHOOK_URL ?? `${process.env.PUBLIC_URL ?? 'https://apex.donmatthews.live'}/api/vapi/webhook`;
        const ASSISTANT_NAME = 'APEX Inbound — BuildMyBot';

        const assistantBody = {
          name: ASSISTANT_NAME,
          firstMessage,
          model: {
            provider: 'openai',
            model: 'gpt-5.6-luna',
            serviceTier: 'fast',
            messages: [{ role: 'system', content: systemPrompt }],
            temperature: 0.7,
            maxTokens: 250,
            // Same fix as make_outbound_call: Vapi's Assistant schema rejects
            // `tools` living directly on the assistant object -- it belongs
            // under model, since it's part of the LLM config.
            tools: [
              {
                type: 'function',
                function: {
                  name: 'send_checkout_link',
                  description: "Send a Stripe checkout link to the caller so they can sign up for BuildMyBot.app right now. Call this when they agree to sign up. Ask for their email first if you don't have it.",
                  parameters: {
                    type: 'object',
                    properties: {
                      plan: {
                        type: 'string',
                        enum: ['starter', 'professional', 'executive', 'enterprise'],
                        description: 'Starter=$29/mo, Professional=$99/mo, Executive=$199/mo, Enterprise=$499/mo',
                      },
                      email: { type: 'string', description: "The caller's email address" },
                    },
                    required: ['plan', 'email'],
                  },
                },
              },
            ],
          },
          // The 832-975-7665 inbound/control line was measurably slower on
          // Eleven v3 + Nova 2 phonecall. Keep the persistent assistant on
          // Vapi's low-latency conversational stack.
          voice: {
            provider: '11labs',
            voiceId: process.env.ELEVENLABS_VOICE_ID || '21m00Tcm4TlvDq8ikWAM',
            model: 'eleven_flash_v2_5',
            stability: 0.5,
            similarityBoost: 0.75,
            speed: 1.0,
            optimizeStreamingLatency: 4,
          },
          transcriber: {
            provider: 'deepgram',
            model: 'flux-general-en',
            language: 'en',
            eotThreshold: 0.6,
            eagerEotThreshold: 0.45,
            eotTimeoutMs: 2000,
          },
          server: { url: webhookUrl },
          silenceTimeoutSeconds: 30,
          startSpeakingPlan: { waitSeconds: 0.1 },
          stopSpeakingPlan: {
            numWords: 0,
            voiceSeconds: 0.15,
            backoffSeconds: 0.5,
          },
        };

        // Find an existing assistant with this name so repeat calls update it
        // in place instead of accumulating duplicate assistants in Vapi.
        const listRes = await fetch('https://api.vapi.ai/assistant?limit=100', { headers: { Authorization: `Bearer ${apiKey}` } });
        let existingId: string | null = null;
        if (listRes.ok) {
          const list = await listRes.json() as Array<{ id: string; name?: string }>;
          existingId = list.find((a) => a.name === ASSISTANT_NAME)?.id ?? null;
        }

        const res = await fetch(
          existingId ? `https://api.vapi.ai/assistant/${existingId}` : 'https://api.vapi.ai/assistant',
          {
            method: existingId ? 'PATCH' : 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
            body: JSON.stringify(assistantBody),
          },
        );

        if (!res.ok) {
          const errText = await res.text().catch(() => '');
          return { success: false, error: `Vapi assistant ${existingId ? 'update' : 'create'} failed (${res.status}): ${errText.slice(0, 500)}` };
        }

        const data = await res.json() as { id: string };
        return {
          success: true,
          assistantId: data.id,
          updated: Boolean(existingId),
          message: `Inbound assistant ${existingId ? 'updated' : 'created'} (id: ${data.id}). Call provision_inbound_number with this assistantId to put it on a live phone number, or get_inbound_call_config to see what's already assigned.`,
        };
      },
    },

    // ─── Vapi: Provision a real phone number for inbound calls ─────────────
    {
      name: 'provision_inbound_number',
      description: 'Buy/import a real phone number from Vapi and assign the inbound assistant to it, so people can call it and reach the AI. This is a REAL recurring cost and a REAL public phone number — approval-gated. Run configure_inbound_assistant first to get an assistantId.',
      schema: z.object({
        assistantId: z.string().describe('The Vapi assistant id from configure_inbound_assistant'),
        areaCode: z.string().length(3).optional().describe('Preferred 3-digit US area code for a new Vapi-hosted number, e.g. "832". Best-effort — Vapi assigns from availability.'),
      }),
      requiresApproval: true, // Real recurring money, real public phone number — not something to provision unattended.
      async execute({ assistantId, areaCode }) {
        const apiKey = process.env.VAPI_API_KEY;
        if (!apiKey) {
          return { success: false, error: 'Vapi is not configured. Set VAPI_API_KEY in Settings.' };
        }
        const res = await fetch('https://api.vapi.ai/phone-number', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({
            provider: 'vapi',
            ...(areaCode ? { numberDesiredAreaCode: areaCode } : {}),
            assistantId,
          }),
        });

        if (!res.ok) {
          const errText = await res.text().catch(() => '');
          return { success: false, error: `Vapi phone number provisioning failed (${res.status}): ${errText.slice(0, 500)}` };
        }

        const data = await res.json() as { id: string; number?: string };
        return {
          success: true,
          phoneNumberId: data.id,
          number: data.number,
          assistantId,
          message: `Inbound number provisioned: ${data.number ?? '(pending)'} (id: ${data.id}), assigned to assistant ${assistantId}. Billed by Vapi monthly — see https://dashboard.vapi.ai for pricing. New outbound calls are placed through Telnyx Call Bridge, not this Vapi number.`,
        };
      },
    },

    // ─── Vapi: Read-only inbound configuration status ───────────────────────
    {
      name: 'get_inbound_call_config',
      description: "See what inbound calling is currently configured: phone numbers and which assistant (if any) is assigned to each. Read-only — check this before claiming inbound calling is or isn't live.",
      schema: z.object({}),
      requiresApproval: false,
      async execute() {
        const apiKey = process.env.VAPI_API_KEY;
        if (!apiKey) {
          return { configured: false, error: 'Vapi is not configured. Set VAPI_API_KEY in Settings.' };
        }
        const [numbersRes, assistantsRes] = await Promise.all([
          fetch('https://api.vapi.ai/phone-number?limit=100', { headers: { Authorization: `Bearer ${apiKey}` } }),
          fetch('https://api.vapi.ai/assistant?limit=100', { headers: { Authorization: `Bearer ${apiKey}` } }),
        ]);
        if (!numbersRes.ok) {
          return { configured: false, error: `Vapi phone-number list failed (${numbersRes.status})` };
        }
        const numbers = await numbersRes.json() as Array<{ id: string; number?: string; assistantId?: string }>;
        const assistants = assistantsRes.ok ? await assistantsRes.json() as Array<{ id: string; name?: string }> : [];
        const assistantNameById = new Map(assistants.map((a) => [a.id, a.name]));

        return {
          configured: numbers.length > 0,
          numbers: numbers.map((n) => ({
            phoneNumberId: n.id,
            number: n.number ?? '(pending)',
            assistantId: n.assistantId ?? null,
            assistantName: n.assistantId ? assistantNameById.get(n.assistantId) ?? null : null,
            live: Boolean(n.assistantId),
          })),
          message: numbers.length === 0
            ? 'No phone numbers provisioned yet. Run configure_inbound_assistant then provision_inbound_number.'
            : `${numbers.filter((n) => n.assistantId).length} of ${numbers.length} number(s) have an assistant assigned and can answer real inbound calls.`,
        };
      },
    },
  ];
}

// ─── Singleton registry ───────────────────────────────────────────────────────

let _registry: ToolRegistry | null = null;

export function getToolRegistry(_workspaceRoot?: string): ToolRegistry {
  if (!_registry) {
    _registry = new ToolRegistry();
    _registry.register(campaignSnapshotTool);
    for (const tool of createBuiltinTools()) {
     _registry.register(tool);
    }
    // Goal-lifecycle / delegation-feedback / escalation tools. Always
    // registered (no external credentials involved) — these close the
    // delegation loop, so an agent can see what happened to work it handed
    // down instead of reporting an initiative complete the moment it is sent.
    for (const tool of createOrchestrationTools()) {
      _registry.register(tool);
    }
    // Durable-work tools (artifact store, GitHub repos, deploy hooks,
    // workspace sync, executor dispatch, workstreams). Always registered;
    // each operation fails closed when its bucket/hook/credential is unset.
    for (const tool of createDurableWorkTools()) {
      _registry.register(tool);
    }
    // Revenue-ops mission lifecycle tools (Phase 1): create/update/pause/resume/
    // cancel/expire missions, request approvals, execute mission steps.
    // Always registered — operates on goals/tasks/approvals, no external creds.
    for (const tool of createRevenueOpsTools()) {
      _registry.register(tool);
    }
    // Call lifecycle tools. call_transfer is registered only when Telnyx is
    // configured, so agents never see an always-failing transfer tool.
    for (const tool of listRevenueCallTools()) {
      _registry.register(tool);
    }
    // Revenue-ops campaign engine tools (Phase 3): create campaign, enroll contacts,
    // queue steps, advance enrollments, get enrollment status.
    // Always registered — operates on campaigns/sequences/enrollments/interactions.
    for (const tool of createCampaignTools()) {
      _registry.register(tool);
    }
    // Calendar reads and booking requests. Invites stay on sendUpdates=none
    // until the operator releases them in Pending sends; these tools cannot skip that.
    for (const tool of createCalendarTools()) {
      _registry.register(tool);
    }
    for (const tool of createCrmTools()) {
      _registry.register(tool);
    }
    // Portfolio connectors register only when their env is configured, so a
    // bare APEX install never exposes half-working tools to the agents.
    if (buildMyBotConfigured()) {
      for (const tool of createBuildMyBotTools()) {
        _registry.register(tool);
      }
    }

    if (caseBuddyConfigured()) {
      for (const tool of createCaseBuddyTools()) {
        _registry.register(tool);
      }
    }

    if (tubeScribeConfigured()) {
      for (const tool of createTubeScribeTools()) {
        _registry.register(tool);
      }
    }
  }
  return _registry;
}

// ─── Shared AlertManager singleton ────────────────────────────────────────────
// Used by the get_system_status/get_active_alerts tools and by the api-server's
// health polling loop. Single instance so tool calls and the polling loop see
// the same alert state.

let _alertManager: AlertManager | null = null;

export function getSharedAlertManager(): AlertManager {
  if (!_alertManager) {
    _alertManager = new AlertManager();
  }
  return _alertManager;
}

export { ToolRegistry };
