import type {
  CreateMissionRequest,
  CreateMissionResponse,
  MissionActionResponse,
  MissionDetail,
  MissionListResponse,
  MissionStats,
  UpdateMissionResponse,
} from './missions.js';
import type { CopilotAction } from '../copilot/actions.js';

const API = '/api';

export interface SendJobView {
  id: string;
  status: string;
  fullAuto: boolean;
  campaignKey: string | null;
  storyKey: string | null;
  confirm1At: string | null;
  confirm2At: string | null;
  codeVerifiedAt: string | null;
  count: number;
  createdAt: string;
  recipients: Array<{
    id: string;
    channel: string;
    destination: string;
    messageText: string;
    status: string;
    released: boolean;
  }>;
}

type ApiErrorBody = {
  error?: string;
  message?: string;
  details?: {
    formErrors?: string[];
    fieldErrors?: Record<string, string[] | undefined>;
  };
};

/**
 * An API failure that keeps the HTTP status code.
 *
 * The plain `Error` thrown below is all most callers need — they render the
 * message and move on. But some failures are *decisions* the caller has to act
 * on rather than report, and the status is the only thing that separates them:
 * `/chat/copilot/status` answers 403 when the Copilot feature is enabled but
 * this device holds no valid operator dashboard session, which is a "sign in
 * again" the operator can fix, not a broken feature they should be told about.
 * Without the code the dashboard could only treat it as "unavailable" and hide
 * the control — which is exactly how Apex Copilot disappeared on a phone whose
 * stored login predated operator sessions.
 */
export class ApiError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

function formatApiErrorDetails(details: ApiErrorBody['details']): string {
  if (!details) return '';
  const messages = [...(details.formErrors ?? [])];
  for (const [field, errors] of Object.entries(details.fieldErrors ?? {})) {
    for (const error of errors ?? []) messages.push(`${field}: ${error}`);
  }
  return messages.join('; ');
}

async function apiFetch<T>(path: string, options?: RequestInit): Promise<T> {
  const token = localStorage.getItem('apex_token');
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...options?.headers as Record<string, string>,
  };

  if (token) {
    headers['Authorization'] = `Bearer ${token}`;
  }
  const operatorSession = localStorage.getItem('apex_operator_session');
  if (operatorSession) headers['X-Apex-Operator-Session'] = operatorSession;
  headers['X-Apex-Caller'] = 'operator-dashboard';

  const res = await fetch(`${API}${path}`, {
    headers,
    ...options,
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({ error: res.statusText })) as ApiErrorBody;
    const summary = err.error ?? err.message ?? `HTTP ${res.status}`;
    // Campaign writes answer 403 (not 401) when the 12-hour operator session
    // minted at password login has expired, while the long-lived bearer token
    // is still valid. Without treating that specific 403 like 401, the panel
    // only showed red error text and offered no way to sign back in.
    const operatorSessionExpired = res.status === 403
      && summary === 'Sign in on the dashboard to change or start a campaign.';
    if (res.status === 401 || operatorSessionExpired) {
      // Drop the stale credentials and tell App to show the login screen,
      // rather than leaving the operator staring at a dead dashboard.
      localStorage.removeItem('apex_token');
      localStorage.removeItem('apex_operator_session');
      window.dispatchEvent(new Event('apex:unauthorized'));
    }
    const details = formatApiErrorDetails(err.details);
    throw new ApiError(details ? `${summary}: ${details}` : summary, res.status);
  }
  return res.json() as Promise<T>;
}

/** Authenticated binary fetch. An <audio src> cannot send the bearer token, so
 *  call recordings are pulled here and handed to the player as an object URL. */
async function apiFetchBlob(path: string): Promise<Blob> {
  const token = localStorage.getItem('apex_token');
  const headers: Record<string, string> = {};
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch(`${API}${path}`, { headers });
  if (!res.ok) {
    if (res.status === 401) {
      localStorage.removeItem('apex_token');
      localStorage.removeItem('apex_operator_session');
      window.dispatchEvent(new Event('apex:unauthorized'));
    }
    const err = await res.json().catch(() => ({ error: res.statusText })) as ApiErrorBody;
    throw new Error(err.error ?? err.message ?? `HTTP ${res.status}`);
  }
  return res.blob();
}

/** Same auth as apiFetch, but returns the body verbatim. `/diagnostics?format=text`
 *  answers in plain text on purpose — it is meant to be pasted into an issue or a
 *  chat, so parsing it into JSON and re-rendering it would defeat the point. */
async function apiFetchText(path: string): Promise<string> {
  const token = localStorage.getItem('apex_token');
  const headers: Record<string, string> = {};
  if (token) headers['Authorization'] = `Bearer ${token}`;
  const res = await fetch(`${API}${path}`, { headers });
  if (!res.ok) {
    // Same 401 handling as apiFetch — otherwise an expired token leaves the
    // button silently dead instead of returning the operator to login.
    if (res.status === 401) {
      localStorage.removeItem('apex_token');
      localStorage.removeItem('apex_operator_session');
      window.dispatchEvent(new Event('apex:unauthorized'));
    }
    throw new Error(`HTTP ${res.status}`);
  }
  return res.text();
}

// ─── Goals ────────────────────────────────────────────────────────────────────

export interface Goal {
  id: string;
  title: string;
  description: string;
  status: string;
  priority: number;
  assignedAgentId: string | null;
  createdAt: string;
  completedAt: string | null;
  result: string | null;
}

export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface ChatResponse {
  reply: string;
  goalCreated?: { id: string; title: string };
  copilot?: { enabled: boolean; actions: CopilotAction[] };
}

export interface VoiceChatTurn {
  id: string;
  sessionId: string;
  role: 'user' | 'assistant';
  text: string;
  createdAt: string;
}

export interface VoiceChatSession {
  id: string;
  startPage: string | null;
  startedAt: string;
  endedAt: string | null;
  turns: VoiceChatTurn[];
}

// ─── Diagnostics ──────────────────────────────────────────────────────────────

export type DiagnosticSeverity = 'critical' | 'warning' | 'ok';

export interface DiagnosticFinding {
  severity: DiagnosticSeverity;
  code: string;
  title: string;
  detail: string;
  action?: string;
}

export interface SpendSnapshot {
  turnEconomy?: {
    scope: 'process'; since: string; requests: number; successfulTools: number; failedTools: number;
    bundlesCreated: number; itemsCoalesced: number; deterministicTasks: number; completedTasks: number;
    successfulToolsPerRequest: number | null; requestsPerCompletedTask: number | null;
    bundlingEnabled: boolean; bundleWindowMs: number;
  };
  /** Workforce output, not raw requests: finished assignments and their cost. */
  efficiency?: {
    since: string;
    completedTasks: number;
    deterministicTasks: number;
    requests: number;
    tasksPerHour: number | null;
    requestsPerCompletedTask: number | null;
    costPerCompletedTaskUsd: number | null;
    tokensPerCompletedTask: number | null;
    restedProviders: string[];
  };
  /** Paid-fallback visibility the operator authorized. */
  qwenFallback?: {
    /** Qwen served a request at some point today. */
    usedToday: boolean;
    /** Qwen is carrying traffic in the current minute. */
    activeNow: boolean;
    requestsUsed: number;
    requestsLastMinute: number;
    requestCap: number;
    spentTodayUsd: number;
    alertThresholdUsd: number;
    alert: boolean;
  };
  /** The exact routes that blocked the most recent inference request. */
  capacityDiagnostics?: {
    at: string;
    resumeAt: string;
    blocks: string[];
    details: string[];
  } | null;
  day: string;
  persistence: 'postgres+memory' | 'memory-only';
  spentUsd: number;
  capUsd: number;
  releasedUsd: number;
  remainingUsd: number;
  pacingEnabled: boolean;
  state: 'disabled' | 'available' | 'paced' | 'daily_cap';
  resumeAt: string | null;
  projectedUsd: number | null;
  hourlyBurnUsd: number | null;
  projected30DayUsd: number | null;
  utilizationPct: number;
  providers: Array<{ provider: string; spentUsd: number }>;
  requests: {
    used: number;
    cap: number;
    configuredCap: number;
    remaining: number | null;
    utilizationPct: number;
    projectedDaily: number | null;
    lastMinute: number;
    ratePerMinute: number;
    pacingEnabled: boolean;
    releasedSoFar: number;
    persistence: 'postgres+memory' | 'memory-only';
    accounts?: Array<{ account: string; openRouterAccount: string | null; requests: number;
      accountRequests: number; cap: number; capReached: boolean; percentOfCap: number | null }>;
    allProviderUsed: number;
    emergencyCap: number;
    directProviders: Array<{
      pool: 'groq' | 'gemini';
      requests: number;
      cap: number;
      remaining: number | null;
      lastMinute: number;
      ratePerMinute: number;
      projectedDailyRequests: number | null;
      pacing: {
        cap: number;
        usedRequests: number;
        requestedRequests: number;
        pacingAllowance: number;
        availableRequests: number | null;
        allowed: boolean;
        reason: 'uncapped' | 'available' | 'paced' | 'daily_cap';
        resumeAt: string | null;
      };
    }>;
  };
  updatedAt: string;
}

export interface GovernanceStatus {
  loop: Array<'observe' | 'hypothesize' | 'verify' | 'implement' | 'monitor' | 'learn' | 'scale'>;
  implementationGate: 'ready' | 'blocked';
  runtime: {
    repoRoot: string;
    buildSha: string;
    sourceBranch: string;
    runtimeEntrypoint: string;
    artifactRoot: string | null;
    databaseConfigured: boolean;
    environmentName: string;
  };
  provenance: {
    verified24h: number;
    failed24h: number;
    latest: {
      action: string;
      agentId: string;
      taskId: string | null;
      at: string;
      reasons: string[];
    } | null;
  };
  outbound: {
    mode: 'fail_closed';
    evaluator: string;
    channels: string[];
    requiresConsent: boolean;
    requiresAllowedGate: boolean;
    gateCounts: { allowed: number; pending: number; denied: number };
    consentCounts: { granted: number; unknown: number; denied: number; revoked: number };
    scalingRule: string;
  };
  configuration: {
    paidFallbackEnabled: boolean;
    paidFallbackFlag: string;
    legacyPaidFallbackPresent: boolean;
    canonicalRepoRootConfigured: boolean;
    sourceBranchConfigured: boolean;
    artifactRootConfigured: boolean;
    databaseConfigured: boolean;
  };
  invariants: Array<{ id: string; ok: boolean; text: string }>;
  observedAt: string;
}

export interface DiagnosticsReport {
  status: DiagnosticSeverity;
  generatedAt: string;
  build: { sha: string | null; builtAt: string | null; startedAt: string; uptimeSeconds: number };
  agents: { total: number; statuses: Record<string, number> };
  taskQueue: {
    attempts: number;
    successes: number;
    failures: number;
    consecutiveFailures: number;
    tasksClaimed: number;
    lastFailureMessage: string | null;
  };
  capacity: {
    deferrals: { lastMinute: number; last15Minutes: number; parkedForMs: number };
    pausedProviders: string[];
    configuredProviders: number;
  };
  memory: { rssMb: number; heapUsedMb: number; tmpUsedMb: number | null };
  findings: DiagnosticFinding[];
}


export interface WebinarAdminSession {
  id: string;
  slug: string;
  title: string;
  description: string | null;
  host_name: string;
  mode: 'autonomous' | 'cohost';
  status: 'draft' | 'live' | 'paused' | 'ended';
  autonomous: boolean;
  current_segment: number;
  segment_started_at: string | null;
  started_at: string | null;
  ended_at: string | null;
  cta_label: string;
  cta_url: string;
  created_at: string;
  updated_at: string;
  attendee_count?: number;
  question_count?: number;
  webinar_id?: string | null;
  scheduled_at?: string | null;
  presenter_state?: string | null;
}

export interface WebinarCatalogEntry {
  id: string;
  slug: string;
  title: string;
  topic: string;
  description: string;
  host_name: string;
  host_avatar: string;
  avatar_provider: string;
  mode: 'autonomous' | 'cohost';
  cta_label: string;
  cta_url: string;
  slides: Array<Record<string, unknown>>;
  knowledge_docs: Array<Record<string, unknown>>;
  qualifying_questions: Array<Record<string, unknown>>;
  status: string;
}

export interface WebinarBlock {
  id: string;
  title: string;
  kicker: string;
  durationSeconds: number;
  bullets: string[];
  narration: string;
  blockType?: 'slide' | 'text' | 'media' | 'cta' | 'pricing';
  mediaUrl?: string;
  mediaKind?: 'image' | 'video';
  ctaLabel?: string;
  ctaUrl?: string;
  engagementPrompt?: string;
}

export interface WebinarDraft {
  title: string;
  description?: string;
  topic?: string;
  hostName?: string;
  hostAvatar?: string;
  avatarProvider?: string;
  ctaLabel?: string;
  ctaUrl?: string;
  status?: 'draft' | 'active' | 'archived';
  slides: WebinarBlock[];
}

export interface WebinarAvatarOption {
  id: string;
  label: string;
  hostName: string;
  provider: string;
  description: string;
  isDefault: boolean;
  configured: boolean;
  brandVoice: { provider: string; voiceId: string; note: string } | null;
  imageUrl?: string | null;
}

export type LeadRating = 'high' | 'medium' | 'low';

export interface WebinarLeadScore {
  score: number;
  rating: LeadRating;
  reason: string;
  facts: {
    businessType: string | null;
    teamSize: string | null;
    missedCalls: string | null;
    objections: string[];
    buyingSignals: string[];
    questionsAsked: number;
    questionsAnswered: number;
    questionsIgnored: number;
  };
}

export interface WebinarLeadSummary extends WebinarLeadScore {
  history: Array<{ turn: number; score: number; rating: LeadRating; reason: string }>;
  recommendedPlan: string;
  nextStep: string;
  generatedAt: string;
}

export interface WebinarChatTurn {
  role: 'user' | 'assistant' | 'presenter' | 'viewer';
  text: string;
  /** Viewer stayed silent after a presenter question. */
  ignored?: boolean;
  /** Viewer line came from the simulated-audience script. */
  simulated?: boolean;
}

export interface WebinarAdminDashboard {
  session: WebinarAdminSession;
  catalog?: WebinarCatalogEntry | null;
  qualifyingAnswers?: Array<{ attendee_id: string; question_id: string; answer: string }>;
  segments: Array<{
    id: string;
    title: string;
    kicker: string;
    durationSeconds: number;
    bullets: string[];
    narration: string;
    demoCue?: string;
  }>;
  attendees: Array<{
    id: string;
    name: string;
    email: string;
    company: string | null;
    phone: string | null;
    engagement_score: number;
    joined_at: string;
    last_seen_at: string;
  }>;
  questions: Array<{
    id: string;
    attendee_id: string;
    question: string;
    answer: string | null;
    status: string;
    created_at: string;
    answered_at: string | null;
  }>;
  producer: {
    timing: 'waiting' | 'on_track' | 'move_on' | 'human_floor' | 'complete';
    elapsedSeconds: number;
    targetSeconds: number;
    secondsRemaining: number;
    recommendation: string;
    highIntentCount: number;
    topLeadNames: string[];
    questionCount: number;
  };
}

export interface CrmContactFilters {
  q?: string;
  tag?: string;
  city?: string;
  state?: string;
  verifiedOnly?: boolean;
  doNotContact?: boolean | null;
  ownerBot?: string;
  lastContactedFrom?: string;
  lastContactedTo?: string;
  replied?: boolean | null;
  campaignId?: string;
  /** Client's company industry. */
  industry?: string;
  /** Has/has not been called. */
  called?: boolean | null;
  /** Has/has not been emailed. */
  emailed?: boolean | null;
  /** Client status: prospect | lead | qualified | client | churned. */
  lifecycleStage?: CrmLifecycleStage | null;
  /** Only contacts with an open follow-up due today (or already overdue). */
  followUpDueToday?: boolean | null;
}

/**
 * Where a person stands: prospect (researched, never contacted), lead
 * (contacted), qualified (answered and fits), client (paying), churned.
 * Only Matthew can move a contact between these.
 */
export type CrmLifecycleStage = 'prospect' | 'lead' | 'qualified' | 'client' | 'churned';

export const CRM_LIFECYCLE_STAGES: CrmLifecycleStage[] = ['prospect', 'lead', 'qualified', 'client', 'churned'];

export interface CrmTask {
  id: string;
  title: string;
  notes: string | null;
  kind: string;
  status: string;
  priority: string;
  dueAt: string | null;
  dueChicago?: string | null;
  contactId: string | null;
  contactName: string | null;
  contactOrganization: string | null;
  overdue: boolean;
}

export interface CrmSuppression {
  id: string;
  channel: string;
  reason: string;
  source: string | null;
  email: string | null;
  phoneE164: string | null;
  createdAt: string;
  expiresAt: string | null;
  liftedAt: string | null;
  liftedBy: string | null;
  liftReason: string | null;
}

export interface CrmLeadImportRow {
  leadId: string;
  companyName: string;
  contactName: string | null;
  email: string | null;
  phone: string | null;
  city: string | null;
  industry: string | null;
  action: 'create' | 'matched' | 'skipped';
  reason?: string;
  existingContactId?: string;
}

export interface CrmLeadImportPreview {
  dryRun: boolean;
  considered: number;
  wouldCreate: number;
  alreadyInBook: number;
  skipped: number;
  rows: CrmLeadImportRow[];
  truncated: boolean;
}

export interface CrmLeadImportBatch {
  id: string;
  status: string;
  appliedBy: string;
  appliedAt: string;
  undoneAt: string | null;
  createdCount: number;
  matched: number;
  skippedCount: number;
  notes: string | null;
}

export interface CrmLeadImportFilters {
  limit?: number;
  status?: string;
  pipelineState?: string;
  industry?: string;
  city?: string;
  campaignId?: string;
  reachableOnly?: boolean;
}

/** A deal on the pipeline board. Amounts arrive in cents and in dollars. */
export interface CrmDeal {
  id: string;
  name: string;
  status: string;
  amountCents: string | null;
  amountUsd: number;
  probability: number | null;
  expectedCloseAt: string | null;
  expectedCloseChicago?: string | null;
  closedAt: string | null;
  nextStep: string | null;
  lostReason: string | null;
  wonReason: string | null;
  notes: string | null;
  stageId: string | null;
  stageName: string | null;
  stagePosition: number | null;
  contactId: string | null;
  contactName: string | null;
  unifiedStage?: string;
  companyId: string | null;
  companyName: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface CrmPipelineBoard {
  timezone: string;
  stages: Array<{ id: string; name: string; position: number; deals: CrmDeal[]; totalUsd: number }>;
  unassigned: { deals: CrmDeal[]; totalUsd: number };
  open: { count: number; totalUsd: number; weightedUsd: number; closingThisMonthUsd: number };
  closed: { won: number; lost: number; wonUsd: number; lostUsd: number };
}

export interface CrmCompanyRow {
  id: string;
  name: string;
  domain: string | null;
  website: string | null;
  industry: string | null;
  employeeCount: number | null;
  contactCount: number;
  openDeals: number;
  openValueUsd: number;
  wonValueUsd: number;
}

export interface CrmCompanyContact {
  id: string;
  name: string;
  email: string | null;
  phoneE164: string | null;
  title: string | null;
  city: string | null;
  state: string | null;
  lifecycleStage: string;
  doNotContact: boolean;
  lastContactedAt: string | null;
  nextFollowUpAt: string | null;
}

export interface CrmCompanyPage {
  timezone: string;
  company: { id: string; name: string; domain: string | null; website: string | null; industry: string | null; employeeCount: number | null; source: string | null };
  contacts: CrmCompanyContact[];
  deals: CrmDeal[];
  totals: { openValueUsd: number; openCount: number; wonValueUsd: number; wonCount: number; lostCount: number };
  openTasks: number;
  lastActivityAt: string | null;
  lastActivityChicago: string | null;
  timeline?: Array<{
    id: string;
    contactId: string | null;
    contactName: string | null;
    channel: string;
    direction: string;
    eventKind: string;
    bodyText: string | null;
    occurredAt: string;
    occurredChicago?: string | null;
  }>;
}

export interface CrmUnifiedPipeline {
  timezone: string;
  stages: Array<{ stage: string; label: string; owner: 'lead' | 'deal'; count: number }>;
  totalLeads: number;
  totalDeals: number;
}

// ─── Overhaul Phase 6: cross-module reporting + integrations ────────────────
export interface CrossModuleOverview {
  funnel: { leads: number; qualified: number; deals: number; won: number; wonUsd: number; leadToWon: number | null };
  campaign: {
    byChannel: Array<{ key: string; staged: number; replies: number; replyRate: number | null }>;
    sent: number; received: number; opens: number; clicks: number;
  };
  newsroom: { enrollments: number; activeEnrollments: number; stoppedReply: number; replyRate: number | null };
  webinar: { attendees: number; answerRate: number | null; conversionRate: number | null; dealsFromAttendees: number };
  agents: { totalOutputs: number; totalPaidBurnUsd: number; costPerOutcomeUsd: number | null };
  velocity: { openDeals: number; avgAgeDays: number | null; staleDeals: number };
  usageBurnUsd: number;
  asOf: string;
}
export interface IntegrationRegistryRow {
  id: string; label: string; category: string;
  state: 'connected' | 'configured' | 'stub' | 'not_connected';
  lastSyncAt: string | null; lastError: string | null; detail: string;
}
export interface AutomationRow {
  id: string; name: string; trigger: string;
  conditions: Array<{ field: string; op: string; value?: unknown }>;
  actions: string[]; status: string;
  lastRunAt: string | null; lastRunOutcome: string | null;
}

// ─── Phase 3: reporting ──────────────────────────────────────────────────────
// Shapes returned by /api/crm/reporting/*. Each report carries the display
// timezone the server rendered it in, plus an `asOf` stamp for the forecast.

export interface CrmReportingRange {
  from?: string | null;
  to?: string | null;
}

export interface CrmFunnelStage {
  stageId: string | null;
  name: string;
  position: number;
  dealCount: number;
  totalUsd: number;
  weightedUsd: number;
  reachedCount: number;
  conversionFromPrevious: number | null;
}

export interface CrmPipelineFunnelReport {
  timezone: string;
  stages: CrmFunnelStage[];
  unassigned: { dealCount: number; totalUsd: number };
  totals: { openCount: number; openUsd: number; weightedUsd: number };
  asOf: string;
}

export interface CrmWinLossReport {
  timezone: string;
  won: number;
  lost: number;
  open: number;
  wonUsd: number;
  lostUsd: number;
  winRate: number | null;
  avgWonUsd: number;
  avgLostUsd: number;
  avgSalesCycleDays: number | null;
  wonReasons: Array<{ reason: string; count: number }>;
  lostReasons: Array<{ reason: string; count: number }>;
}

export interface CrmForecastMonth {
  month: string;
  dealCount: number;
  totalUsd: number;
  weightedUsd: number;
}

export interface CrmRevenueForecastReport {
  timezone: string;
  openUsd: number;
  weightedUsd: number;
  committedUsd: number;
  likelyUsd: number;
  wonToDateUsd: number;
  byMonth: CrmForecastMonth[];
  asOf: string;
}

export interface CrmSourceRow {
  source: string;
  dealCount: number;
  totalUsd: number;
  wonCount: number;
  wonUsd: number;
  winRate: number | null;
}

export interface CrmEmailActivity {
  sent: number;
  delivered: number;
  opened: number;
  clicked: number;
  bounced: number;
  complained: number;
  openRate: number | null;
  clickRate: number | null;
  bounceRate: number | null;
}

export interface CrmActivityReport {
  timezone: string;
  emails: CrmEmailActivity;
  calls: { total: number; connected: number; appointmentsBooked: number; byDisposition: Array<{ disposition: string; count: number }> };
  tasks: { open: number; completed: number; cancelled: number; overdue: number; completionRate: number | null };
  timeline: { total: number; outbound: number; inbound: number; internal: number };
}

export interface CrmContactGrowthReport {
  timezone: string;
  total: number;
  newInRange: number;
  doNotContact: number;
  byLifecycle: Array<{ stage: string; count: number }>;
  byStatus: Array<{ status: string; count: number }>;
  byMonth: Array<{ month: string; count: number }>;
}

export type CrmProductionGranularity = 'day' | 'week' | 'month';
export type CrmProductionGroupBy = 'none' | 'agent' | 'contact' | 'industry' | 'category';

export interface CrmProductionParams extends CrmReportingRange {
  granularity?: CrmProductionGranularity;
  groupBy?: CrmProductionGroupBy;
  /** 'sales' | 'fundraising' | 'all' (default). */
  callKind?: string;
  /** Drop the owner rehearsal number from the counts. */
  excludeInternal?: boolean;
}

export interface CrmProductionMetrics {
  calls: number;
  /** Distinct matched contacts (else numbers) among connected calls. */
  contactsReached: number;
  demos: number;
  callbacks: number;
  connected: number;
  dispositions: Record<string, number>;
}

export interface CrmProductionRow extends CrmProductionMetrics {
  /** Chicago period start, YYYY-MM-DD (Monday for week, 1st for month). */
  period: string;
  periodStart: string;
  groupKey: string;
  groupLabel: string;
  agentId: string | null;
  callKind: string | null;
  contactId: string | null;
  phone: string | null;
}

export interface CrmProductionReport {
  timezone: string;
  granularity: CrmProductionGranularity;
  groupBy: CrmProductionGroupBy;
  callKind: string | null;
  excludeInternal: boolean;
  range: { from: string | null; to: string | null };
  rows: CrmProductionRow[];
  totals: CrmProductionMetrics;
  asOf: string;
}

export interface CrmReportingOverview {
  timezone: string;
  range: { from: string | null; to: string | null };
  funnel: CrmPipelineFunnelReport;
  winLoss: CrmWinLossReport;
  forecast: CrmRevenueForecastReport;
  sources: CrmSourceRow[];
  activity: CrmActivityReport;
  contacts: CrmContactGrowthReport;
  asOf: string;
}

/** Shared `?from=&to=` builder for the reporting endpoints. */
export function crmRangeQuery(range?: CrmReportingRange): string {
  const qs = new URLSearchParams();
  if (range?.from) qs.set('from', range.from);
  if (range?.to) qs.set('to', range.to);
  const query = qs.toString();
  return query ? `?${query}` : '';
}

// ─── Phase 3: marketing integrations ─────────────────────────────────────────

export interface CrmConnectorField {
  key: string;
  label: string;
  secret: boolean;
  required: boolean;
  placeholder?: string;
}

export interface CrmMarketingConnector {
  id: string;
  name: string;
  description: string;
  docsUrl: string;
  category: string;
  capabilities: string[];
  audienceField: string;
  fields: CrmConnectorField[];
}

/** A credential field as it leaves the API: never the value, only whether set. */
export interface CrmMaskedField {
  key: string;
  label: string;
  secret: boolean;
  set: boolean;
}

export interface CrmMarketingConnection {
  provider: string;
  name: string;
  status: string;
  externalAccountId: string | null;
  audience: string | null;
  fields: CrmMaskedField[];
  capabilities: string[];
  createdAt: string;
  updatedAt: string;
}

export interface CrmMarketingSyncRow {
  id: string;
  provider: string;
  status: string;
  audience: string | null;
  pushed: number;
  skipped: number;
  failed: number;
  error: string | null;
  createdBy: string;
  startedAt: string;
  finishedAt: string | null;
}

export interface CrmIntegrationsResponse {
  connectors: CrmMarketingConnector[];
  connections: CrmMarketingConnection[];
  syncs: CrmMarketingSyncRow[];
}

export interface CrmConnectionTestResult {
  provider: string;
  status: 'connected' | 'invalid_key' | 'degraded' | 'not_configured';
  detail: string;
  httpStatus: number | null;
}

export interface CrmMarketingSyncResult {
  ok: boolean;
  provider: string;
  status: 'ok' | 'partial' | 'error';
  pushed: number;
  skipped: number;
  failed: number;
  errors: string[];
  syncId: string;
  considered: number;
}

export interface CrmNormalizedWebhookEvent {
  provider: string;
  kind: 'subscribe' | 'unsubscribe' | 'bounce' | 'other';
  email: string | null;
  eventType: string;
}

/** One query builder for the contact list, the export, and the copilot. */
export function crmFilterQuery(params?: CrmContactFilters): string {
  const qs = new URLSearchParams();
  if (params?.q) qs.set('q', params.q);
  if (params?.tag) qs.set('tag', params.tag);
  if (params?.city) qs.set('city', params.city);
  if (params?.state) qs.set('state', params.state);
  if (params?.verifiedOnly) qs.set('verified', 'true');
  if (params?.doNotContact === true) qs.set('doNotContact', 'true');
  if (params?.doNotContact === false) qs.set('doNotContact', 'false');
  if (params?.ownerBot) qs.set('ownerBot', params.ownerBot);
  if (params?.lastContactedFrom) qs.set('lastContactedFrom', params.lastContactedFrom);
  if (params?.lastContactedTo) qs.set('lastContactedTo', params.lastContactedTo);
  if (params?.replied === true) qs.set('replied', 'true');
  if (params?.replied === false) qs.set('replied', 'false');
  if (params?.campaignId) qs.set('campaignId', params.campaignId);
  if (params?.industry) qs.set('industry', params.industry);
  if (params?.called === true) qs.set('called', 'true');
  if (params?.called === false) qs.set('called', 'false');
  if (params?.emailed === true) qs.set('emailed', 'true');
  if (params?.emailed === false) qs.set('emailed', 'false');
  if (params?.lifecycleStage) qs.set('lifecycleStage', params.lifecycleStage);
  if (params?.followUpDueToday === true) qs.set('followUpDueToday', 'true');
  return qs.toString();
}

export interface CrmContact {
  id: string;
  firstName: string | null;
  lastName: string | null;
  organizationName: string | null;
  title: string | null;
  email: string | null;
  phoneE164: string | null;
  website: string | null;
  city: string | null;
  state: string | null;
  tags: string[] | null;
  notes: string | null;
  ownerBot: string | null;
  doNotContact: boolean;
  doNotContactReason: string | null;
  doNotContactSetBy: string | null;
  lastContactedAt: string | null;
  lastReplyAt: string | null;
  nextFollowUpAt: string | null;
  followUpPaused: boolean;
  lifecycleStage: CrmLifecycleStage | string;
  lifecycleStageChangedAt: string | null;
  lifecycleStageChangedBy: string | null;
  lastContactedChicago?: string | null;
  lastReplyChicago?: string | null;
  nextFollowUpChicago?: string | null;
}

export interface CrmIdentifier {
  id: string;
  kind: string;
  value: string;
  verified: boolean;
  sourceUrl: string | null;
  foundAt: string | null;
}

export interface CrmTimelineRow {
  id: string;
  occurredAt: string;
  occurredChicago: string;
  channel: string;
  direction: string;
  actorName: string;
  eventKind: string;
  subject: string | null;
  bodyText: string | null;
  bodyHtml: string | null;
  provider: string | null;
  providerMessageId: string | null;
  attachments: Array<{ filename?: string; storageKey?: string; contentType?: string; sizeBytes?: number }>;
}

export interface CrmMeeting {
  id: string;
  title: string | null;
  startsAt: string | null;
  endsAt: string | null;
  status: string | null;
}

export interface CrmActivityEvent {
  id: string;
  kind: 'email' | 'sms' | 'call' | 'timeline';
  channel: string;
  occurredAt: string;
  occurredChicago: string;
  summary: string;
  direction: string | null;
  actor: string | null;
  detail: Record<string, unknown> | null;
}

export interface CrmContactDetail {
  timezone: string;
  contact: CrmContact;
  identifiers: CrmIdentifier[];
  meetings: CrmMeeting[];
  timeline: CrmTimelineRow[];
  activity: CrmActivityEvent[];
}

export interface CrmUnmatched {
  id: string;
  fromAddress: string | null;
  subject: string | null;
  bodyText: string | null;
  receivedAt: string;
}

export interface CrmDuplicate {
  kind: 'email' | 'phone' | 'domain';
  value: string;
  contactIds: string[];
}

// ─── Newsroom ────────────────────────────────────────────────────────────────

export interface NewsroomStory {
  id: string;
  headline: string;
  summary: string;
  body: string;
  category: string;
  urgency: 'standard' | 'developing' | 'urgent';
  status: 'draft' | 'published' | 'archived';
  sourceKind?: string;
  sourceUrl?: string | null;
  topicTags?: string[];
  createdBy: string;
  publishedAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface NewsroomDissemination {
  id: string;
  storyId: string;
  channel: 'email' | 'sms' | 'phone' | 'social';
  status: 'staged' | 'awaiting_clearance' | 'ready' | 'blocked' | 'failed';
  audience: string;
  recipientCount: number;
  subject: string | null;
  messageText: string;
  platform: string | null;
  sendJobId: string | null;
  detail: Record<string, unknown>;
  createdAt: string;
}

export interface NewsroomChannel {
  channel: 'email' | 'sms' | 'phone' | 'social';
  configured: boolean;
  provider: string;
  note: string;
}

export interface NewsroomAudience {
  reach: { total: number; email: number; phone: number };
  tags: string[];
}

export interface NewsroomDisseminateRequest {
  channels: Array<'email' | 'sms' | 'phone' | 'social'>;
  audience: { tag?: string; state?: string; lifecycleStage?: string };
  email?: { subject: string; html: string };
  sms?: { text: string };
  call?: { script: string; openingLine?: string };
  social?: { platforms: Array<'x' | 'facebook' | 'instagram' | 'linkedin'>; text: string };
}

export interface NewsroomStagedResult {
  channel: 'email' | 'sms' | 'phone' | 'social';
  platform: string | null;
  status: string;
  recipientCount: number;
  sendJobId: string | null;
  reason?: string;
}

// Newsroom calls: Marcus Cole and Hank Vance.
export type NewsroomCallerId = 'marcus' | 'hank';
export type NewsroomCallTypeId = 'fundraising' | 'news_alert' | 'investigative' | 'custom';

export interface NewsroomCall {
  id: string;
  campaignId: string | null;
  caller: NewsroomCallerId;
  callType: NewsroomCallTypeId;
  personName: string | null;
  phoneE164: string;
  opening: string;
  brief: string;
  status: 'queued' | 'dialing' | 'talking' | 'done' | 'no_answer' | 'machine' | 'failed' | 'unknown' | 'blocked' | 'cancelled';
  note: string | null;
  notBefore: string | null;
  conversationId: string | null;
  dialedAt: string | null;
  seconds: number | null;
  costCents: number;
  optedOut: boolean;
  summary: string | null;
  createdAt: string;
  hasTranscript?: boolean;
  transcript?: Array<{ who: 'caller' | 'person'; text: string }> | null;
}

export interface NewsroomCallCampaign {
  id: string;
  name: string;
  caller: NewsroomCallerId;
  callType: NewsroomCallTypeId;
  status: 'ready' | 'running' | 'paused' | 'stopped' | 'done';
  statusNote: string | null;
  atOnce: number;
  maxMinutes: number;
  capCents: number;
  spentCents: number;
  counts: Partial<Record<NewsroomCall['status'], number>>;
  createdAt: string;
}

export interface NewsroomCallsOverview {
  callers: Array<{ id: NewsroomCallerId; name: string; role: string; greeting: string; fromNumber: string | null }>;
  callTypes: Array<{ id: NewsroomCallTypeId; label: string; opening: string; brief: string; okText: string }>;
  limits: { atOnce: number; dayCents: number; spentCents: number; centsPerMinute: number; maxMinutes: number; people: number };
  campaigns: NewsroomCallCampaign[];
  calls: NewsroomCall[];
}

export interface NewsroomCallPitch {
  caller: NewsroomCallerId;
  callType: NewsroomCallTypeId;
  opening: string;
  brief: string;
  maxMinutes: number;
}

export interface NewsroomListPerson {
  line: number;
  name: string | null;
  phone: string;
  timezone: string | null;
  ok: boolean;
  problem: string | null;
}

export interface NewsroomSegment {
  id: string;
  name: string;
  criteria: Record<string, unknown>;
  status: string;
  createdAt: string;
}

export interface NewsroomSequence {
  id: string;
  name: string;
  steps: Array<{ channel: string; delayDays: number }>;
  templates: Record<string, unknown>;
  status: string;
  createdAt: string;
}

export interface NewsroomEnrollment {
  id: string;
  storyId: string;
  contactId: string;
  status: string;
  stepIndex: number;
  nextAt: string | null;
  stopReason: string | null;
  enrolledAt: string;
}

export interface NewsroomHubMessage {
  id: string;
  storyId: string;
  contactId: string;
  stepIndex: number;
  channel: string;
  destination: string;
  subject: string | null;
  body: string;
  status: string;
  sendJobId: string | null;
  scheduledAt: string | null;
  createdAt: string;
}

export interface NewsroomHub {
  segments: NewsroomSegment[];
  sequences: NewsroomSequence[];
  enrollments: NewsroomEnrollment[];
  logs: {
    outbound: NewsroomHubMessage[];
    received: Array<{
      id: string;
      contactId: string | null;
      channel: string;
      subject: string | null;
      bodyText: string | null;
      occurredAt: string;
    }>;
  };
  pendingApprovals: number;
}

export interface NewsroomPreview {
  dryRun: true;
  includedContacts: number;
  excludedCounts: Record<string, number>;
  messages: Array<{
    contactId: string;
    contactName: string | null;
    stepIndex: number;
    channel: string;
    scheduledAt: string;
    destination: string;
    subject: string | null;
    body: string;
    priorDiscussionRef: string | null;
  }>;
  confirmation: string;
}

export interface NewsroomPlanRequest {
  segmentId?: string;
  criteria?: Record<string, unknown>;
  sequenceId?: string;
  steps?: Array<{ channel: 'email' | 'sms' | 'phone'; delayDays: number }>;
}


export type BriefingRange = 'today' | 'week';
export interface BriefingDrill {
  kind: string;
  city?: string;
  source?: string;
  disposition?: string;
}
export interface BriefingHeadline {
  id: string; text: string; count: number;
  area: string | null; source: string | null; drill: BriefingDrill;
}
export interface BriefingResponse {
  timezone: string;
  range: BriefingRange;
  window: { from: string; to: string };
  generatedAt: string;
  status: 'ok' | 'no_activity' | 'unavailable';
  counters: {
    callsAttempted: number | null;
    callsAnswered: number | null;
    contactsAdded: number | null;
    uniqueLeadsFound: number | null;
  };
  counterSources: Record<string, string>;
  headlines: BriefingHeadline[];
  outcomes: Array<{ id: string; text: string; count: number; drill: BriefingDrill }>;
  urgent: Array<{ id: string; text: string; drill: BriefingDrill }>;
}
export interface BriefingRecordsResponse {
  timezone: string;
  range: BriefingRange;
  window: { from: string; to: string };
  total: number | null;
  records: Array<{
    id: string; label: string; at: string;
    area: string | null; source: string | null; status: string | null;
  }>;
}

export type PilotApplicationStatus = 'new' | 'reviewing' | 'contacted' | 'accepted' | 'declined';
export interface PilotApplication {
  id: string;
  sell: string;
  reach: string;
  qualified: string;
  email: string;
  status: PilotApplicationStatus | string;
  created_at: string;
  /** This applicant's Stripe payment link, when APEX_PILOT_PAYMENT_LINK is set. */
  payment_link?: string;
}

export const api = {
  pilot: {
    applications: () => apiFetch<{ applications: PilotApplication[]; paymentLinkConfigured?: boolean }>('/pilot/admin/applications'),
    setStatus: (id: string, status: PilotApplicationStatus) =>
      apiFetch<{ application: { id: string; status: string } }>(`/pilot/admin/applications/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify({ status }),
      }),
  },
  auth: {
    websocketTicket: () => apiFetch<{ ticket: string }>('/auth/websocket-ticket', { method: 'POST' }),
  },


  briefing: {
    get: (range: BriefingRange) => apiFetch<BriefingResponse>(`/briefing?range=${range}`),
    records: (range: BriefingRange, drill: BriefingDrill, limit = 50, offset = 0) => {
      const qs = new URLSearchParams({ range, kind: drill.kind, limit: String(limit), offset: String(offset) });
      if (drill.city !== undefined) qs.set('city', drill.city);
      if (drill.source !== undefined) qs.set('source', drill.source);
      if (drill.disposition !== undefined) qs.set('disposition', drill.disposition);
      return apiFetch<BriefingRecordsResponse>(`/briefing/records?${qs.toString()}`);
    },
  },

  aiCallConsents: {
    list: () => apiFetch<{ consents: Array<{
      id: string;
      fullName: string;
      phoneE164: string;
      businessName: string;
      email: string;
      grantedAt: string;
      expiresAt: string;
      revokedAt: string | null;
      revokedReason: string | null;
    }> }>('/ai-call-consents'),
    optOuts: () => apiFetch<{ optOuts: Array<{
      id: string;
      contactId: string | null;
      phoneE164: string | null;
      email: string | null;
      channel: string;
      reason: string;
      source: string | null;
      createdAt: string;
      liftedAt: string | null;
    }> }>('/ai-call-consents/opt-outs'),
    readiness: () => apiFetch<{
      sellerName: string;
      sellerLegalNameSet: boolean;
      formUrl: string;
      wording: string;
    }>('/ai-call-consents/readiness'),
    revoke: (id: string, reason: string) => apiFetch<{ revoked: boolean }>(`/ai-call-consents/${encodeURIComponent(id)}/revoke`, {
      method: 'POST',
      body: JSON.stringify({ reason }),
    }),
  },

  sendSafeguard: {
    list: () => apiFetch<{ locked: boolean; jobs: SendJobView[] }>('/send-safeguard/jobs'),
    status: () => apiFetch<{ locked: boolean }>('/send-safeguard/status'),
    confirm: (id: string, step: 1 | 2) => apiFetch<{ job: { id: string; status: string } }>(`/send-safeguard/jobs/${encodeURIComponent(id)}/confirm`, {
      method: 'POST',
      body: JSON.stringify({ step, source: 'operator-dashboard' }),
    }),
    code: (id: string, code: string) => apiFetch<{ job: { id: string; status: string } }>(`/send-safeguard/jobs/${encodeURIComponent(id)}/code`, {
      method: 'POST',
      body: JSON.stringify({ code, source: 'operator-dashboard' }),
    }),
    release: (id: string, recipientId: string) => apiFetch<{ dispatched: { sent: boolean } }>(`/send-safeguard/jobs/${encodeURIComponent(id)}/release`, {
      method: 'POST',
      body: JSON.stringify({ recipientId, source: 'operator-dashboard' }),
    }),
    stop: (id: string) => apiFetch<{ job: { status: string } }>(`/send-safeguard/jobs/${encodeURIComponent(id)}/stop`, {
      method: 'POST',
      body: JSON.stringify({ source: 'operator-dashboard' }),
    }),
    fullAuto: (id: string, fullAuto: boolean) => apiFetch<{ job: { fullAuto: boolean } }>(`/send-safeguard/jobs/${encodeURIComponent(id)}/full-auto`, {
      method: 'POST',
      body: JSON.stringify({ fullAuto, source: 'operator-dashboard' }),
    }),
    setCode: (code: string, password: string) => apiFetch<{ ok: boolean }>('/send-safeguard/code', {
      method: 'POST',
      body: JSON.stringify({ code, password, source: 'operator-dashboard' }),
    }),
    unlock: (password: string) => apiFetch<{ ok: boolean }>('/send-safeguard/unlock', {
      method: 'POST',
      body: JSON.stringify({ password, source: 'operator-dashboard' }),
    }),
  },

  newsroom: {
    overview: () =>
      apiFetch<{ stories: NewsroomStory[]; disseminations: NewsroomDissemination[]; channels: NewsroomChannel[] }>('/newsroom'),
    audience: () => apiFetch<NewsroomAudience>('/newsroom/audience'),
    createStory: (body: {
      headline: string;
      summary?: string;
      body?: string;
      category?: string;
      urgency?: 'standard' | 'developing' | 'urgent';
    }) =>
      apiFetch<{ story: NewsroomStory }>('/newsroom/stories', {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    updateStory: (
      id: string,
      body: Partial<Pick<NewsroomStory, 'headline' | 'summary' | 'body' | 'category' | 'urgency' | 'status'>>,
    ) =>
      apiFetch<{ story: NewsroomStory }>(`/newsroom/stories/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      }),
    deleteStory: (id: string) =>
      apiFetch<{ ok: boolean }>(`/newsroom/stories/${encodeURIComponent(id)}`, { method: 'DELETE' }),
    disseminate: (id: string, body: NewsroomDisseminateRequest) =>
      apiFetch<{ storyId: string; audience: string; reachableContacts: number; staged: NewsroomStagedResult[] }>(
        `/newsroom/stories/${encodeURIComponent(id)}/disseminate`,
        { method: 'POST', body: JSON.stringify(body) },
      ),
    hub: () => apiFetch<NewsroomHub>('/newsroom/hub'),
    createSegment: (body: { name: string; criteria: Record<string, unknown> }) =>
      apiFetch<{ confirmation: string }>('/newsroom/segments', {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    createSequence: (body: { name: string }) =>
      apiFetch<{ confirmation: string }>('/newsroom/sequences', {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    importFeed: (feedUrl: string) =>
      apiFetch<{ imported: number; skippedDuplicates: number; confirmation: string }>(
        '/newsroom/feed/import',
        { method: 'POST', body: JSON.stringify({ feedUrl }) },
      ),
    preview: (id: string, body: NewsroomPlanRequest) =>
      apiFetch<NewsroomPreview>(`/newsroom/stories/${encodeURIComponent(id)}/preview`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    enroll: (id: string, body: NewsroomPlanRequest) =>
      apiFetch<{ enrolled: number; plannedMessages: number; confirmation: string }>(
        `/newsroom/stories/${encodeURIComponent(id)}/enroll`,
        { method: 'POST', body: JSON.stringify(body) },
      ),
    processDue: () =>
      apiFetch<{ due: number; staged: number; stopped: number; confirmation: string }>(
        '/newsroom/drip/process-due',
        { method: 'POST', body: JSON.stringify({}) },
      ),
    stopEnrollment: (id: string) =>
      apiFetch<{ confirmation: string }>(`/newsroom/enrollments/${encodeURIComponent(id)}/stop`, {
        method: 'POST',
        body: JSON.stringify({}),
      }),
    calls: {
      overview: () => apiFetch<NewsroomCallsOverview>('/newsroom/calls'),
      one: (id: string) => apiFetch<{ call: NewsroomCall }>(`/newsroom/calls/calls/${encodeURIComponent(id)}`),
      readList: (text: string) =>
        apiFetch<{ people: NewsroomListPerson[] }>('/newsroom/calls/list', { method: 'POST', body: JSON.stringify({ text }) }),
      setup: (caller: NewsroomCallerId, fromNumber: string) =>
        apiFetch<{ fromNumber: string }>('/newsroom/calls/setup', { method: 'POST', body: JSON.stringify({ caller, fromNumber }) }),
      limits: (body: { atOnce?: number; dayCents?: number }) =>
        apiFetch<{ atOnce: number; dayCents: number }>('/newsroom/calls/limits', { method: 'PATCH', body: JSON.stringify(body) }),
      place: (body: NewsroomCallPitch & { phone: string; name?: string; ok: boolean; okNote?: string }) =>
        apiFetch<{ callId: string }>('/newsroom/calls/calls', { method: 'POST', body: JSON.stringify(body) }),
      act: (id: string, action: 'hang-up' | 'do-not-call') =>
        apiFetch<{ ok: boolean }>(`/newsroom/calls/calls/${encodeURIComponent(id)}/${action}`, { method: 'POST', body: '{}' }),
      createCampaign: (body: NewsroomCallPitch & {
        name: string;
        people: Array<{ phone: string; name: string | null; ok: boolean }>;
        okNote?: string;
        atOnce: number;
        capCents: number;
      }) =>
        apiFetch<{ campaignId: string; people: number; skipped: Array<{ phone: string; name: string | null; why: string }>; mostCents: number }>(
          '/newsroom/calls/campaigns', { method: 'POST', body: JSON.stringify(body) }),
      startCampaign: (id: string, body: { step?: 1 | 2; code?: string }) =>
        apiFetch<{ status: 'running' | 'waiting'; needs?: 'first_confirm' | 'second_confirm' | 'code' }>(
          `/newsroom/calls/campaigns/${encodeURIComponent(id)}/start`, { method: 'POST', body: JSON.stringify(body) }),
      endCampaign: (id: string, action: 'pause' | 'stop') =>
        apiFetch<{ status: string }>(`/newsroom/calls/campaigns/${encodeURIComponent(id)}/${action}`, { method: 'POST', body: '{}' }),
    },
  },


  workforce: {
    overview: () => apiFetch<WorkforceOverview>('/workforce/overview'),
    activity: (limit = 50) =>
      apiFetch<{ activity: WorkforceActivityItem[] }>(`/workforce/activity?limit=${limit}`).then((r) => r.activity),
    delegations: () =>
      apiFetch<{ delegations: WorkforceDelegation[] }>('/workforce/delegations').then((r) => r.delegations),
    practicePitchPlan: (leadId: string) =>
      apiFetch<{ runId: string; plan: PracticePitchPlan; dialEndpoint: string }>(
        `/workforce/practice-pitch/lead/${encodeURIComponent(leadId)}/plan`,
      ),
  },

  webinars: {
    list: () =>
      apiFetch<{ sessions: WebinarAdminSession[] }>('/webinar/admin/sessions').then((r) => r.sessions),
    catalog: () =>
      apiFetch<{ webinars: WebinarCatalogEntry[] }>('/webinar/admin/catalog').then((r) => r.webinars),
    createCatalog: (body: { title: string; topic?: string; mode?: 'autonomous' | 'cohost'; hostAvatar?: string }) =>
      apiFetch<{ webinar: WebinarCatalogEntry }>('/webinar/admin/catalog', {
        method: 'POST',
        body: JSON.stringify(body),
      }).then((r) => r.webinar),
    saveCatalog: (draft: WebinarDraft, id?: string) =>
      apiFetch<{ webinar: WebinarCatalogEntry }>(id ? `/webinar/admin/catalog/${encodeURIComponent(id)}` : '/webinar/admin/catalog', {
        method: id ? 'PATCH' : 'POST',
        body: JSON.stringify({ ...draft, avatarProvider: 'anam', status: draft.status ?? 'draft' }),
      }).then((r) => r.webinar),
    builderAvatars: () =>
      apiFetch<{ avatars: WebinarAvatarOption[]; factsSource: string }>('/webinar/admin/builder/avatars'),
    builderAssist: (body: { draft: WebinarDraft; message: string; history: WebinarChatTurn[] }) =>
      apiFetch<{ reply: string; draft: WebinarDraft; applied: string[]; rejected: string[]; model: string | null }>('/webinar/admin/builder/assist', {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    builderRehearse: (body: { draft: WebinarDraft; slideIndex: number; message?: string; history: WebinarChatTurn[]; brief?: boolean; autoAdvance?: boolean; ignored?: boolean }) =>
      apiFetch<{ say: string; askedQuestion: boolean; lead: WebinarLeadScore; slideIndex: number; presenter: { name: string; avatar: string; configured: boolean }; model: string | null }>('/webinar/admin/builder/rehearse', {
        method: 'POST',
        body: JSON.stringify({ ...body, history: body.history.map((t) => ({ role: t.role, text: t.text, ...(t.ignored ? { ignored: true } : {}) })), mode: 'rehearsal' }),
      }),
    builderLeadSummary: (body: { history: WebinarChatTurn[]; scoreHistory: WebinarLeadSummary['history']; sessionId?: string; attendeeId?: string }) =>
      apiFetch<{ summary: WebinarLeadSummary; storage: { stored: boolean; where: string } }>('/webinar/admin/builder/lead-summary', {
        method: 'POST',
        body: JSON.stringify({ ...body, history: body.history.map((t) => ({ role: t.role, text: t.text, ...(t.ignored ? { ignored: true } : {}) })) }),
      }),
    builderTts: async (text: string, avatar?: string): Promise<Blob> => {
      const token = localStorage.getItem('apex_token');
      const res = await fetch(`${API}/webinar/admin/builder/tts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify({ text, avatar }),
      });
      if (!res.ok) throw new Error('Presenter voice unavailable (' + res.status + ')');
      return res.blob();
    },
    create: (body?: { title?: string; description?: string; mode?: 'autonomous' | 'cohost'; ctaLabel?: string; ctaUrl?: string; webinarId?: string; scheduledAt?: string }) =>
      apiFetch<{ session: WebinarAdminSession }>('/webinar/admin/sessions', {
        method: 'POST',
        body: JSON.stringify(body ?? {}),
      }).then((r) => r.session),
    dashboard: (id: string) =>
      apiFetch<WebinarAdminDashboard>(`/webinar/admin/${encodeURIComponent(id)}/dashboard`),
    start: (id: string) =>
      apiFetch<{ session: WebinarAdminSession }>(`/webinar/admin/${encodeURIComponent(id)}/start`, { method: 'POST' }).then((r) => r.session),
    pause: (id: string) =>
      apiFetch<{ session: WebinarAdminSession }>(`/webinar/admin/${encodeURIComponent(id)}/pause`, { method: 'POST' }).then((r) => r.session),
    resume: (id: string) =>
      apiFetch<{ session: WebinarAdminSession }>(`/webinar/admin/${encodeURIComponent(id)}/resume`, { method: 'POST' }).then((r) => r.session),
    end: (id: string) =>
      apiFetch<{ session: WebinarAdminSession }>(`/webinar/admin/${encodeURIComponent(id)}/end`, { method: 'POST' }).then((r) => r.session),
    segment: (id: string, segment: number) =>
      apiFetch<{ session: WebinarAdminSession }>(`/webinar/admin/${encodeURIComponent(id)}/segment`, {
        method: 'POST',
        body: JSON.stringify({ segment }),
      }).then((r) => r.session),
    mode: (id: string, autonomous: boolean) =>
      apiFetch<{ session: WebinarAdminSession }>(`/webinar/admin/${encodeURIComponent(id)}/mode`, {
        method: 'POST',
        body: JSON.stringify({ autonomous }),
      }).then((r) => r.session),
    message: (id: string, message: string) =>
      apiFetch<{ ok: boolean }>(`/webinar/admin/${encodeURIComponent(id)}/message`, {
        method: 'POST',
        body: JSON.stringify({ message }),
      }),
    presenter: (id: string, action: 'handoff_to_avatar' | 'take_back' | 'start_autonomous' | 'stop_autonomous' | 'end') =>
      apiFetch<{ session: WebinarAdminSession; presenterState: string }>(
        `/webinar/admin/${encodeURIComponent(id)}/presenter`,
        { method: 'POST', body: JSON.stringify({ action }) },
      ),
    followupEnroll: (id: string) =>
      apiFetch<{ ok: boolean; enrolled: number; eligible: number; approvalGated: boolean }>(
        `/webinar/admin/${encodeURIComponent(id)}/followup-enroll`,
        { method: 'POST', body: JSON.stringify({}) },
      ),
    followup: (id: string) =>
      apiFetch<{ goalId: string; qualifiedAttendees: number }>(
        `/webinar/admin/${encodeURIComponent(id)}/followup`,
        { method: 'POST' },
      ),
  },
  goals: {
    list: () => apiFetch<{ goals: Goal[] }>('/goals').then((r) => r.goals),
    get: (id: string) => apiFetch<{ goal: Goal }>(`/goals/${id}`).then((r) => r.goal),
    submit: (data: { title: string; description: string; priority?: number }) =>
      apiFetch<{ goalId: string }>('/goals', { method: 'POST', body: JSON.stringify(data) }),
    updateStatus: (id: string, status: string) =>
      apiFetch(`/goals/${id}`, { method: 'PATCH', body: JSON.stringify({ status }) }),
  },

  chat: {
    // A real conversational turn — Apex decides for itself whether to answer
    // directly or deploy a goal. See packages/api-server/src/routes/chat.ts.
    // `page` = the Apex screen Don is currently viewing, sent so the model
    // can resolve "this/that" references to what's on his screen.
    message: (
      message: string,
      history: ChatTurn[],
      page?: string,
      copilot?: { enabled: boolean; pageId?: string; sessionId: string },
    ) =>
      apiFetch<ChatResponse>('/chat/message', {
        method: 'POST',
        body: JSON.stringify({ message, history, page, copilot }),
      }),
    copilotStatus: () => apiFetch<{ enabled: boolean }>('/chat/copilot/status'),
    auditCopilotAction: (
      sessionId: string,
      action: CopilotAction,
      status: 'executed' | 'failed' | 'stopped',
      reason?: string,
    ) =>
      apiFetch<{ logged: true }>('/chat/copilot/audit', {
        method: 'POST',
        body: JSON.stringify({ sessionId, action, status, reason }),
      }),
    auditCopilotSession: (
      sessionId: string,
      event: 'started' | 'stopped',
      reason?: string,
    ) =>
      apiFetch<{ logged: true }>('/chat/copilot/session-audit', {
        method: 'POST',
        body: JSON.stringify({ sessionId, event, reason }),
      }),
    // Durable history of live browser voice calls (live-voice.ts) — every
    // attempt, including ones that never connected, since the session row is
    // written before Deepgram is even contacted.
    voiceSessions: (limit = 20) =>
      apiFetch<{ sessions: VoiceChatSession[] }>(`/chat/voice-sessions?limit=${limit}`).then((r) => r.sessions),
  },

  tasks: {
    list: (params?: { status?: string; agentId?: string; goalId?: string }) => {
      const qs = new URLSearchParams(params as Record<string, string>).toString();
      return apiFetch<{ tasks: Task[] }>(`/tasks${qs ? `?${qs}` : ''}`).then((r) => r.tasks);
    },
    get: (id: string) => apiFetch<{ task: Task }>(`/tasks/${id}`).then((r) => r.task),
    update: (id: string, data: Partial<Task>) =>
      apiFetch(`/tasks/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
  },

  agents: {
    list: () => apiFetch<{ agents: Agent[] }>('/agents').then((r) => r.agents),
    get: (id: string) => apiFetch<{ agent: Agent }>(`/agents/${id}`).then((r) => r.agent),
    memory: (id: string) => apiFetch<{ memories: Memory[] }>(`/agents/${id}/memory`).then((r) => r.memories),
    reconfigure: (id: string, data: { concurrency?: number; maxIterations?: number }) =>
      apiFetch<{ success: boolean; applied: Record<string, unknown> }>(`/agents/${id}`, {
        method: 'PATCH',
        body: JSON.stringify(data),
      }),
  },

  logs: {
    list: (limit?: number) =>
      apiFetch<{ logs: LogEntry[] }>(`/logs${limit ? `?limit=${limit}` : ''}`).then((r) => r.logs),
    activity: (limit = 2000) =>
      apiFetch<{ logs: LogEntry[] }>(
        `/logs?kind=operator_activity&limit=${Math.max(1, Math.min(limit, 5000))}`,
      ).then((r) => r.logs),
  },

  approvals: {
    // kind defaults server-side to 'approval' — gated calls where an agent is
    // actually blocked. Pass 'escalation' for the ask-Don messages.
    list: (status = 'pending', kind: ApprovalKind = 'approval') =>
      apiFetch<{ approvals: Approval[] }>(
        `/approvals?status=${encodeURIComponent(status)}&kind=${encodeURIComponent(kind)}`,
      ).then((r) => r.approvals),
    counts: () => apiFetch<{ approval: number; escalation: number }>('/approvals/counts'),
    approve: (id: string, note?: string) =>
      apiFetch(`/approvals/${id}/approve`, { method: 'POST', body: JSON.stringify({ note }) }),
    reject: (id: string, note?: string) =>
      apiFetch(`/approvals/${id}/reject`, { method: 'POST', body: JSON.stringify({ note }) }),
    acknowledge: (id: string, note?: string) =>
      apiFetch(`/approvals/${id}/acknowledge`, { method: 'POST', body: JSON.stringify({ note }) }),
    batch: (ids: string[], action: 'approve' | 'reject' | 'acknowledge', note?: string) =>
      apiFetch<{ resolved: number; failed: string[]; action: string }>('/approvals/batch', {
        method: 'POST',
        body: JSON.stringify({ ids, action, note }),
      }),
  },

  projects: {
    list: () => apiFetch<{ projects: ProjectRow[] }>('/projects').then((r) => r.projects),
    policy: () => apiFetch<AutonomyPolicyCatalog>('/projects/autonomy-policy'),
    update: (id: string, data: { autonomyLevel?: string; autoapproveTools?: string[] }) =>
      apiFetch<{ updated: boolean; project: ProjectRow }>(`/projects/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(data),
      }),
  },

  campaigns: {
    list: () => apiFetch<{ campaigns: CampaignProgress[] }>('/campaigns').then((r) => r.campaigns),
    get: (id: string) =>
      apiFetch<{ campaign: CampaignProgress & { icp: CampaignIcp; result: string | null }; segments: CampaignSegment[] }>(
        `/campaigns/${id}`,
      ),
    leads: (id: string) =>
      apiFetch<{ leads: ResearchedLead[] }>(`/campaigns/${id}/leads`).then((r) => r.leads),
    create: (body: {
      name: string;
      industries: string[];
      cities: string[];
      states?: string[];
      national?: boolean;
      targetLeads?: number;
      pushToBuildmybot?: boolean;
      notes?: string;
    }) => apiFetch<{ campaignId: string; segments: number }>('/campaigns', { method: 'POST', body: JSON.stringify(body) }),
    control: (id: string, action: 'pause' | 'resume' | 'cancel') =>
      apiFetch<{ status: string }>(`/campaigns/${id}/${action}`, { method: 'POST' }),
  },

  territories: {
    list: (params?: { status?: string; exclusivityType?: string; industry?: string; geography?: string; limit?: number }) => {
      const qs = new URLSearchParams();
      if (params?.status) qs.set('status', params.status);
      if (params?.exclusivityType) qs.set('exclusivityType', params.exclusivityType);
      if (params?.industry) qs.set('industry', params.industry);
      if (params?.geography) qs.set('geography', params.geography);
      if (params?.limit) qs.set('limit', String(params.limit));
      const query = qs.toString();
      return apiFetch<{ territories: TerritoryExclusivity[]; byStatus: Record<string, number> }>(
        `/territories${query ? `?${query}` : ''}`,
      );
    },
    create: (body: Partial<TerritoryExclusivity>) =>
      apiFetch<{ territory: TerritoryExclusivity }>('/territories', { method: 'POST', body: JSON.stringify(body) }),
    update: (id: string, body: Partial<TerritoryExclusivity>) =>
      apiFetch<{ territory: TerritoryExclusivity }>(`/territories/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(body),
      }),
  },

  emailCampaigns: {
    list: () => apiFetch<{ campaigns: EmailCampaignProgress[] }>('/email-campaigns').then((r) => r.campaigns),
    sends: (params?: { limit?: number; scope?: 'all' | 'campaign' | 'one-off'; status?: string }) => {
      const qs = new URLSearchParams();
      if (params?.limit) qs.set('limit', String(params.limit));
      if (params?.scope && params.scope !== 'all') qs.set('scope', params.scope);
      if (params?.status) qs.set('status', params.status);
      const query = qs.toString();
      return apiFetch<{ sends: EmailSendRow[] }>(`/email-campaigns/sends${query ? `?${query}` : ''}`).then((r) => r.sends);
    },
    get: (id: string) =>
      apiFetch<{ campaign: EmailCampaignProgress & { subjectTemplate: string; bodyTemplate: string; result: string | null; failureGroups?: Array<{ reason: string; count: number }>; lastDeliveryEventAt?: string | null }; sends: EmailSendRow[] }>(
        `/email-campaigns/${id}`,
      ),
    control: (id: string, action: 'pause' | 'resume' | 'cancel') =>
      apiFetch<{ status: string }>(`/email-campaigns/${id}/${action}`, { method: 'POST' }),
    fromPlaybook: (playbookId: string) =>
      apiFetch<{ campaignId: string; totalTargets: number; message: string }>('/email-campaigns/from-playbook', {
        method: 'POST',
        body: JSON.stringify({ playbookId }),
      }),
  },

  tools: {
    list: () => apiFetch<{ tools: ToolInfo[] }>('/tools').then((r) => r.tools),
    invoke: (name: string, args: Record<string, unknown>) =>
      apiFetch<unknown>(`/tools/${name}`, { method: 'POST', body: JSON.stringify(args) }),
  },

  settings: {
    // Never returns plaintext values — status only (configured: boolean).
    listIntegrations: () =>
      apiFetch<{ integrations: { key: string; configured: boolean }[] }>('/settings/integrations').then((r) => r.integrations),
    saveIntegration: (key: string, value: string) =>
      apiFetch<{ ok: boolean; key: string; configured: boolean }>('/settings/integrations', {
        method: 'POST',
        body: JSON.stringify({ key, value }),
      }),
    clearIntegration: (key: string) =>
      apiFetch<{ ok: boolean; key: string; configured: boolean }>(`/settings/integrations/${encodeURIComponent(key)}`, {
        method: 'DELETE',
      }),
  },

  diagnostics: {
    get: () => apiFetch<DiagnosticsReport>('/diagnostics'),
    text: () => apiFetchText('/diagnostics?format=text'),
  },

  governance: {
    status: () => apiFetch<GovernanceStatus>('/governance/status'),
  },

  spend: {
    live: () => apiFetch<SpendSnapshot>('/spend'),
  },

  health: {
    // Component report from the authenticated HealthMonitor route (/api/health).
    // Capacity, spend, accounts, and workers are `detail` (/api/health/detail).
    // Public GET /health is status + build only; this client does not call it.
    report: () => apiFetch<HealthReport>('/health'),
    detail: () => apiFetch<Record<string, unknown>>('/health/detail'),
    components: () => apiFetch<ComponentHealthRow[]>('/health/components'),
    alerts: () => apiFetch<{ alerts: HealthAlert[]; summary: AlertSummary }>('/health/alerts'),
    acknowledge: (alertId: string) =>
      apiFetch(`/health/alerts/${alertId}/acknowledge`, { method: 'POST' }),
  },

  calendar: {
    agenda: (start: string, end: string) =>
      apiFetch<{ items: CalendarAgendaItem[]; timezone: string }>(`/calendar/agenda?start=${encodeURIComponent(start)}&end=${encodeURIComponent(end)}`),
    settings: () => apiFetch<{ settings: CalendarSettingsPayload; status: CalendarConnectionStatus }>('/calendar/settings'),
    saveSettings: (settings: CalendarSettingsPayload) =>
      apiFetch<{ settings: CalendarSettingsPayload }>('/calendar/settings', { method: 'PUT', body: JSON.stringify(settings) }),
    googleStart: () => apiFetch<{ url: string }>('/calendar/google/start'),
    googleCalendars: () => apiFetch<{ calendars: Array<{ id: string; summary: string; primary: boolean }> }>('/calendar/google/calendars'),
    timeline: (contactId: string) =>
      apiFetch<{ contactId: string; timezone: string; rows: CalendarTimelineRow[] }>(`/calendar/contacts/${contactId}/timeline`),
  },

  jobs: {
    list: () => apiFetch<ScheduledJobRow[]>('/jobs'),
    create: (data: { name: string; jobType: string; cronExpression?: string; scheduledAt?: string; targetAgentId?: string; payload?: Record<string, unknown>; priority?: number }) =>
      apiFetch<ScheduledJobRow>('/jobs', { method: 'POST', body: JSON.stringify(data) }),
    update: (id: string, data: { cronExpression?: string; payload?: Record<string, unknown>; priority?: number; enabled?: boolean }) =>
      apiFetch<ScheduledJobRow>(`/jobs/${id}`, { method: 'PATCH', body: JSON.stringify(data) }),
    toggle: (id: string) => apiFetch<ScheduledJobRow>(`/jobs/${id}/toggle`, { method: 'POST' }),
    remove: (id: string) => apiFetch(`/jobs/${id}`, { method: 'DELETE' }),
    history: (id: string) => apiFetch<JobExecutionRow[]>(`/jobs/${id}/history`),
  },

  artifacts: {
    list: (params?: { project?: string; task?: string; kind?: string; limit?: number }) => {
      const qs = new URLSearchParams(params as Record<string, string>).toString();
      return apiFetch<ArtifactRow[]>(`/artifacts${qs ? `?${qs}` : ''}`);
    },
    downloadUrl: (id: string) => `${API}/artifacts/${id}/download`,
    upload: (data: { fileName: string; content: string; mimeType?: string; kind?: string; projectId?: string; taskId?: string }) =>
      apiFetch<{ id: string; objectName: string; sizeBytes: number; sha256: string }>('/artifacts', {
        method: 'POST',
        body: JSON.stringify(data),
      }),
  },

  learning: {
    outcomes: (role?: string) => apiFetch<TaskOutcomeRow[]>(`/learning/outcomes${role ? `?role=${role}` : ''}`),
    insights: () => apiFetch<LearningInsightRow[]>('/learning/insights'),
    recommendations: (params?: { status?: string; page?: number; pageSize?: number; search?: string; type?: string }) => {
      const query = new URLSearchParams();
      if (params?.status) query.set('status', params.status);
      if (params?.page) query.set('page', String(params.page));
      if (params?.pageSize) query.set('pageSize', String(params.pageSize));
      if (params?.search) query.set('search', params.search);
      if (params?.type) query.set('type', params.type);
      return apiFetch<PaginatedStrategyRecommendations>(`/learning/recommendations?${query.toString()}`);
    },
    respondRecommendation: (id: string, action: 'approve' | 'reject') =>
      apiFetch(`/learning/recommendations/${id}/respond`, { method: 'POST', body: JSON.stringify({ action }) }),
    applyRecommendation: (id: string) =>
      apiFetch<{ success: boolean; status: string; changes: Record<string, unknown> }>(`/learning/recommendations/${id}/apply`, { method: 'POST' }),
    analyze: () => apiFetch<{ success: boolean; patternsCreated: number }>('/learning/analyze', { method: 'POST' }),
    cleanupRecommendations: (execute: boolean) => apiFetch<StrategyCleanupSummary>('/learning/recommendations/cleanup', {
      method: 'POST',
      body: JSON.stringify({ execute, confirm: execute ? 'CLEAN_DUPLICATE_STRATEGIES' : undefined }),
    }),
    baselines: () => apiFetch<PerformanceBaselineRow[]>('/learning/baselines'),
  },

  cicd: {
    status: () => apiFetch<CicdStatusSummary>('/cicd/status'),
    runTest: () => apiFetch<TestRunReportRow>('/cicd/test', { method: 'POST' }),
    runLint: () => apiFetch<LintRunReportRow>('/cicd/lint', { method: 'POST' }),
    build: () => apiFetch<BuildResultRow>('/cicd/build', { method: 'POST' }),
    deploy: (environment?: string, platform?: string) =>
      apiFetch<DeploymentRow>('/cicd/deploy', { method: 'POST', body: JSON.stringify({ environment, platform }) }),
    rollback: (deploymentId: string) =>
      apiFetch<{ success: boolean; rolledBackId: string }>('/cicd/rollback', { method: 'POST', body: JSON.stringify({ deploymentId }) }),
    history: () => apiFetch<PipelineRunRow[]>('/cicd/history'),
  },

  multiapp: {
    list: () => apiFetch<ApplicationRow[]>('/applications'),
    register: (id: string, name: string, repoUrl: string) =>
      apiFetch<{ success: boolean }>('/applications', { method: 'POST', body: JSON.stringify({ id, name, repoUrl }) }),
    health: (id: string) => apiFetch<{ status: string; healthScore: number }>(`/applications/${id}/health`),
    delegate: (id: string, taskName: string) =>
      apiFetch<{ taskId: number; appId: string }>(`/applications/${id}/delegate`, { method: 'POST', body: JSON.stringify({ taskName }) }),
    sharedInsights: () => apiFetch<Array<{ id: string; key: string; value: string }>>('/applications/shared-insights'),
  },

  predictive: {
    forecast: () => apiFetch<PredictiveForecastRow>('/predictive/tasks-forecast'),
    risks: () => apiFetch<{ latestAssessment: RiskAssessmentRow; riskHistory: RiskAssessmentRow[] }>('/predictive/risks'),
  },

  leads: {
    list: (params?: { status?: string; pipelineState?: string; industry?: string; city?: string; limit?: number }) => {
      const qs = new URLSearchParams();
      if (params?.status) qs.set('status', params.status);
      if (params?.pipelineState) qs.set('pipelineState', params.pipelineState);
      if (params?.industry) qs.set('industry', params.industry);
      if (params?.city) qs.set('city', params.city);
      if (params?.limit) qs.set('limit', String(params.limit));
      const query = qs.toString();
      return apiFetch<{ leads: ResearchedLead[]; total: number }>(`/leads${query ? `?${query}` : ''}`);
    },
    stats: () => apiFetch<LeadStats>('/leads/stats'),
    // Full-list export. The server caps one response at 10,000 rows
    // (EXPORT_MAX_LIMIT is generous, but a single unbounded response would
    // blow the Node heap), so page through with offset until every row is
    // fetched and stitch one CSV. Only the repeated header line of pages
    // after the first is stripped, so quoted cells with embedded newlines
    // survive intact.
    exportCsv: async () => {
      const token = localStorage.getItem('apex_token');
      const headers: Record<string, string> = {};
      if (token) headers['Authorization'] = `Bearer ${token}`;
      const PAGE = 10_000;
      const chunks: string[] = [];
      let offset = 0;
      let total = 0;
      for (;;) {
        const res = await fetch(`${API}/leads/export?limit=${PAGE}&offset=${offset}`, { headers });
        if (!res.ok) throw new Error(`Lead export failed (HTTP ${res.status})`);
        const text = await res.text();
        if (!text) break;
        const eol = text.includes('\r\n') ? '\r\n' : '\n';
        const headerEnd = text.indexOf(eol);
        chunks.push(offset === 0 ? text : (headerEnd >= 0 ? text.slice(headerEnd + eol.length) : ''));
        const rows = Number(res.headers.get('X-Export-Rows') ?? '0');
        total = Number(res.headers.get('X-Total-Count') ?? String(total)) || total;
        offset += rows || PAGE;
        if (rows < PAGE || (total > 0 && offset >= total)) break;
      }
      const csv = chunks.filter(Boolean).join('\r\n') + '\r\n';
      return new Blob([csv], { type: 'text/csv' });
    },
    updateStatus: (id: string, status: string) =>
      apiFetch(`/leads/${id}`, { method: 'PATCH', body: JSON.stringify({ status }) }),
    importPreview: (body: { csv?: string; rows?: Array<Record<string, string>>; provider?: string; overwrite?: boolean }) =>
      apiFetch<LeadImportResult>('/leads/import', { method: 'POST', body: JSON.stringify({ ...body, commit: false }) }),
    importCommit: (body: { csv?: string; rows?: Array<Record<string, string>>; provider?: string; overwrite?: boolean }) =>
      apiFetch<LeadImportResult>('/leads/import', { method: 'POST', body: JSON.stringify({ ...body, commit: true }) }),
  },

  crm: {
    list: (params?: CrmContactFilters) => {
      const query = crmFilterQuery(params);
      return apiFetch<{ timezone: string; contacts: CrmContact[] }>(`/crm/contacts${query ? `?${query}` : ''}`);
    },
    // The CRM's second record type: researched leads, same facet vocabulary.
    leads: (params?: CrmContactFilters) => {
      const qs = new URLSearchParams();
      if (params?.q) qs.set('q', params.q);
      if (params?.industry) qs.set('industry', params.industry);
      if (params?.city) qs.set('city', params.city);
      if (params?.called === true) qs.set('called', 'true');
      if (params?.called === false) qs.set('called', 'false');
      if (params?.emailed === true) qs.set('emailed', 'true');
      if (params?.emailed === false) qs.set('emailed', 'false');
      if (params?.campaignId) qs.set('campaignId', params.campaignId);
      const query = qs.toString();
      return apiFetch<{ recordType: string; leads: ResearchedLead[] }>(`/crm/leads${query ? `?${query}` : ''}`);
    },
    get: (id: string) => apiFetch<CrmContactDetail>(`/crm/contacts/${encodeURIComponent(id)}`),
    setDoNotContact: (id: string, value: boolean, reason?: string) =>
      apiFetch<{ ok: boolean }>(`/crm/contacts/${encodeURIComponent(id)}/do-not-contact`, {
        method: 'POST',
        body: JSON.stringify({ value, reason }),
      }),
    unmatched: () => apiFetch<CrmUnmatched[]>('/crm/unmatched'),
    attachUnmatched: (id: string, contactId: string) =>
      apiFetch<{ ok: boolean; timelineId: string }>(`/crm/unmatched/${encodeURIComponent(id)}/attach`, {
        method: 'POST',
        body: JSON.stringify({ contactId }),
      }),
    duplicates: () => apiFetch<CrmDuplicate[]>('/crm/duplicates'),
    merge: (winnerId: string, loserId: string) =>
      apiFetch<{ ok: boolean }>('/crm/merge', {
        method: 'POST',
        body: JSON.stringify({ winnerId, loserId, explicit: true }),
      }),
    exportCsv: (params?: CrmContactFilters) => {
      const query = crmFilterQuery(params);
      const token = localStorage.getItem('apex_token');
      const headers: Record<string, string> = {};
      if (token) headers['Authorization'] = `Bearer ${token}`;
      return fetch(`${API}/crm/contacts/export${query ? `?${query}` : ''}`, { headers }).then(async (r) => {
        // Never save an error body as a .csv: a 401/500 used to download
        // silently as a spreadsheet full of JSON.
        if (!r.ok) throw new Error(`Contact export failed (HTTP ${r.status})`);
        return r.blob();
      });
    },

    // ─── Phase 1: the parts you work in every day ──────────────────────────
    stages: () => apiFetch<{ stages: CrmLifecycleStage[]; priorities: string[] }>('/crm/contacts/statuses'),
    createContact: (body: Record<string, unknown>) =>
      apiFetch<{ ok: boolean; contactId: string }>('/crm/contacts', { method: 'POST', body: JSON.stringify(body) }),
    updateContact: (id: string, patch: Record<string, unknown>) =>
      apiFetch<{ ok: boolean; changed: string[] }>(`/crm/contacts/${encodeURIComponent(id)}`, {
        method: 'PATCH',
        body: JSON.stringify(patch),
      }),
    setTags: (id: string, body: { add?: string[]; remove?: string[]; replace?: string[] }) =>
      apiFetch<{ ok: boolean; tags: string[] }>(`/crm/contacts/${encodeURIComponent(id)}/tags`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    setLifecycle: (id: string, stage: CrmLifecycleStage, reason?: string) =>
      apiFetch<{ ok: boolean; changed: boolean; from: string; to: string }>(`/crm/contacts/${encodeURIComponent(id)}/lifecycle`, {
        method: 'POST',
        body: JSON.stringify({ stage, reason }),
      }),
    logCall: (id: string, body: { direction?: 'inbound' | 'outbound'; outcome?: string; notes?: string; occurredAt?: string; durationSeconds?: number }) =>
      apiFetch<{ ok: boolean; timelineId: string }>(`/crm/contacts/${encodeURIComponent(id)}/calls`, {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    tasks: {
      due: () => apiFetch<{ date: string; timezone: string; tasks: CrmTask[] }>('/crm/tasks/due'),
      list: (params?: { status?: string; contactId?: string }) => {
        const qs = new URLSearchParams();
        if (params?.status) qs.set('status', params.status);
        if (params?.contactId) qs.set('contactId', params.contactId);
        const query = qs.toString();
        return apiFetch<{ timezone: string; tasks: CrmTask[] }>(`/crm/tasks${query ? `?${query}` : ''}`);
      },
      create: (body: { title: string; contactId?: string; dueAt?: string; dueInDays?: number; priority?: string; kind?: string; notes?: string }) =>
        apiFetch<{ ok: boolean; taskId: string }>('/crm/tasks', { method: 'POST', body: JSON.stringify(body) }),
      complete: (id: string, notes?: string) =>
        apiFetch<{ ok: boolean }>(`/crm/tasks/${encodeURIComponent(id)}/complete`, {
          method: 'POST',
          body: JSON.stringify({ notes }),
        }),
      cancel: (id: string, reason?: string) =>
        apiFetch<{ ok: boolean }>(`/crm/tasks/${encodeURIComponent(id)}/cancel`, {
          method: 'POST',
          body: JSON.stringify({ reason }),
        }),
      reschedule: (id: string, dueAt: string) =>
        apiFetch<{ ok: boolean; dueAt: string | null }>(`/crm/tasks/${encodeURIComponent(id)}/reschedule`, {
          method: 'POST',
          body: JSON.stringify({ dueAt }),
        }),
    },
    leadImport: {
      preview: (filters: CrmLeadImportFilters) =>
        apiFetch<CrmLeadImportPreview>('/crm/leads/import/preview', { method: 'POST', body: JSON.stringify(filters) }),
      apply: (filters: CrmLeadImportFilters) =>
        apiFetch<{ ok: boolean; batchId: string; created: number; matched: number; skipped: number }>('/crm/leads/import', {
          method: 'POST',
          body: JSON.stringify({ ...filters, confirm: true }),
        }),
      list: () => apiFetch<{ imports: CrmLeadImportBatch[] }>('/crm/leads/imports'),
      undo: (batchId: string) =>
        apiFetch<{ ok: boolean; removed: number; kept: number; keptReasons: Array<{ contactId: string; reason: string }> }>(
          `/crm/leads/import/${encodeURIComponent(batchId)}/undo`,
          { method: 'POST' },
        ),
    },
    suppressions: {
      forContact: (contactId: string) =>
        apiFetch<{ suppressions: CrmSuppression[] }>(`/crm/contacts/${encodeURIComponent(contactId)}/suppressions`),
      active: () => apiFetch<{ suppressions: CrmSuppression[]; timezone: string }>('/crm/suppressions'),
      lift: (id: string, body: { reason?: string; alsoClearDoNotContact?: boolean }) =>
        apiFetch<{ ok: boolean; channel: string; clearedDoNotContact: boolean; contactId: string | null }>(
          `/crm/suppressions/${encodeURIComponent(id)}/lift`,
          { method: 'POST', body: JSON.stringify(body) },
        ),
    },

    // ─── Phase 2: the pipeline, and the company behind it ──────────────────
    pipeline: () => apiFetch<CrmPipelineBoard>('/crm/pipeline'),
    unifiedPipeline: () => apiFetch<CrmUnifiedPipeline>('/crm/pipeline/unified'),
    graduateLead: (leadId: string) =>
      apiFetch<{ ok: boolean; contactId: string; companyId: string; dealId: string; created: { contact: boolean; company: boolean; deal: boolean } }>(
        `/crm/leads/${encodeURIComponent(leadId)}/graduate`,
        { method: 'POST', body: JSON.stringify({}) },
      ),
    deals: {
      list: (params?: { contactId?: string; companyId?: string }) => {
        const qs = new URLSearchParams();
        if (params?.contactId) qs.set('contactId', params.contactId);
        if (params?.companyId) qs.set('companyId', params.companyId);
        const query = qs.toString();
        return apiFetch<{ timezone: string; deals: CrmDeal[] }>(`/crm/deals${query ? `?${query}` : ''}`);
      },
      create: (body: {
        name: string;
        contactId?: string;
        companyId?: string;
        stageId?: string;
        amount?: string | number;
        probability?: number | null;
        expectedCloseAt?: string;
        nextStep?: string;
        notes?: string;
      }) => apiFetch<{ ok: boolean; dealId: string }>('/crm/deals', { method: 'POST', body: JSON.stringify(body) }),
      update: (id: string, patch: Record<string, unknown>) =>
        apiFetch<{ ok: boolean; changed: string[] }>(`/crm/deals/${encodeURIComponent(id)}`, {
          method: 'PATCH',
          body: JSON.stringify(patch),
        }),
      move: (id: string, stageId: string) =>
        apiFetch<{ ok: boolean; from: string | null; to: string | null }>(`/crm/deals/${encodeURIComponent(id)}/move`, {
          method: 'POST',
          body: JSON.stringify({ stageId }),
        }),
      close: (id: string, body: { outcome: 'won' | 'lost'; amount?: string | number; reason?: string }) =>
        apiFetch<{ ok: boolean; status: 'won' | 'lost'; contactId: string | null; clientStatusChanged: boolean }>(
          `/crm/deals/${encodeURIComponent(id)}/close`,
          { method: 'POST', body: JSON.stringify(body) },
        ),
    },
    companies: {
      list: (params?: { q?: string; industry?: string; sort?: string; limit?: number; offset?: number }) => {
        const qs = new URLSearchParams();
        if (params?.q) qs.set('q', params.q);
        if (params?.industry) qs.set('industry', params.industry);
        if (params?.sort) qs.set('sort', params.sort);
        if (params?.limit) qs.set('limit', String(params.limit));
        if (params?.offset) qs.set('offset', String(params.offset));
        const query = qs.toString();
        return apiFetch<{ timezone: string; companies: CrmCompanyRow[]; total: number; limit: number; offset: number }>(`/crm/companies${query ? `?${query}` : ''}`);
      },
      get: (id: string) => apiFetch<CrmCompanyPage>(`/crm/companies/${encodeURIComponent(id)}`),
    },

    // ─── Phase 3: reporting (read-only) ─────────────────────────────────────
    reporting: {
      overview: (range?: CrmReportingRange) => apiFetch<CrmReportingOverview>(`/crm/reporting/overview${crmRangeQuery(range)}`),
      funnel: (range?: CrmReportingRange) => apiFetch<CrmPipelineFunnelReport>(`/crm/reporting/funnel${crmRangeQuery(range)}`),
      winLoss: (range?: CrmReportingRange) => apiFetch<CrmWinLossReport>(`/crm/reporting/win-loss${crmRangeQuery(range)}`),
      forecast: (range?: CrmReportingRange) => apiFetch<CrmRevenueForecastReport>(`/crm/reporting/forecast${crmRangeQuery(range)}`),
      sources: (range?: CrmReportingRange) =>
        apiFetch<{ timezone: string; sources: CrmSourceRow[] }>(`/crm/reporting/sources${crmRangeQuery(range)}`),
      activity: (range?: CrmReportingRange) => apiFetch<CrmActivityReport>(`/crm/reporting/activity${crmRangeQuery(range)}`),
      production: (params?: CrmProductionParams) => {
        const qs = new URLSearchParams();
        if (params?.from) qs.set('from', params.from);
        if (params?.to) qs.set('to', params.to);
        if (params?.granularity) qs.set('granularity', params.granularity);
        if (params?.groupBy) qs.set('groupBy', params.groupBy);
        if (params?.callKind) qs.set('callKind', params.callKind);
        if (params?.excludeInternal) qs.set('excludeInternal', 'true');
        const query = qs.toString();
        return apiFetch<CrmProductionReport>(`/crm/reporting/production${query ? `?${query}` : ''}`);
      },
      productionExportCsv: async (params?: CrmProductionParams) => {
        const qs = new URLSearchParams();
        if (params?.from) qs.set('from', params.from);
        if (params?.to) qs.set('to', params.to);
        if (params?.granularity) qs.set('granularity', params.granularity);
        if (params?.groupBy) qs.set('groupBy', params.groupBy);
        if (params?.callKind) qs.set('callKind', params.callKind);
        if (params?.excludeInternal) qs.set('excludeInternal', 'true');
        const query = qs.toString();
        const token = localStorage.getItem('apex_token');
        const headers: Record<string, string> = {};
        if (token) headers['Authorization'] = `Bearer ${token}`;
        const res = await fetch(`${API}/crm/reporting/production/export${query ? `?${query}` : ''}`, { headers });
        if (!res.ok) throw new Error(`Production export failed (HTTP ${res.status})`);
        return res.blob();
      },
      contacts: (range?: CrmReportingRange) => apiFetch<CrmContactGrowthReport>(`/crm/reporting/contacts${crmRangeQuery(range)}`),
      crossModule: (range?: CrmReportingRange) =>
        apiFetch<CrossModuleOverview>(`/reporting-integrations/overview${crmRangeQuery(range)}`),
      registry: () =>
        apiFetch<{ integrations: IntegrationRegistryRow[] }>('/reporting-integrations/registry'),
      automations: () =>
        apiFetch<{ automations: AutomationRow[] }>('/reporting-integrations/automations'),
      automationDryRun: (id: string, records: Array<Record<string, unknown>>) =>
        apiFetch<{ matched: number; total: number; note: string }>(
          `/reporting-integrations/automations/${encodeURIComponent(id)}/dry-run`,
          { method: 'POST', body: JSON.stringify({ records }) },
        ),
    },

    // ─── Phase 3: marketing integrations ────────────────────────────────────
    integrations: {
      list: () => apiFetch<CrmIntegrationsResponse>('/crm/integrations'),
      syncs: (params?: { provider?: string; limit?: number }) => {
        const qs = new URLSearchParams();
        if (params?.provider) qs.set('provider', params.provider);
        if (params?.limit) qs.set('limit', String(params.limit));
        const query = qs.toString();
        return apiFetch<{ syncs: CrmMarketingSyncRow[] }>(`/crm/integrations/syncs${query ? `?${query}` : ''}`);
      },
      save: (
        provider: string,
        body: { name?: string; credentials: Record<string, string>; audience?: string; externalAccountId?: string },
      ) =>
        apiFetch<{ ok: boolean; provider: string; id: string }>(`/crm/integrations/${encodeURIComponent(provider)}`, {
          method: 'POST',
          body: JSON.stringify(body),
        }),
      remove: (provider: string) =>
        apiFetch<{ ok: boolean; removed: boolean }>(`/crm/integrations/${encodeURIComponent(provider)}`, { method: 'DELETE' }),
      test: (provider: string) =>
        apiFetch<CrmConnectionTestResult>(`/crm/integrations/${encodeURIComponent(provider)}/test`, { method: 'POST' }),
      sync: (provider: string, body?: { tag?: string; lifecycleStage?: string; limit?: number }) =>
        apiFetch<CrmMarketingSyncResult>(`/crm/integrations/${encodeURIComponent(provider)}/sync`, {
          method: 'POST',
          body: JSON.stringify(body ?? {}),
        }),
      webhook: (provider: string, body: unknown) =>
        apiFetch<{ ok: boolean; event: CrmNormalizedWebhookEvent; appliedContactIds: string[] }>(
          `/crm/integrations/${encodeURIComponent(provider)}/webhook`,
          { method: 'POST', body: JSON.stringify(body) },
        ),
    },
  },

  suggestions: {
    list: () => apiFetch<SuggestionsResponse>('/suggestions'),
    github: (repo?: string) =>
      apiFetch<GitHubSuggestionsResponse>(`/suggestions/github${repo ? `?repo=${encodeURIComponent(repo)}` : ''}`),
    githubReview: () =>
      apiFetch<GitHubSuggestionsResponse & { reviewedRepos: number }>('/suggestions/github/review', { method: 'POST' }),
    githubRepoIncluded: (fullName: string, included: boolean) =>
      apiFetch<GitHubSuggestionsResponse>('/suggestions/github/repos', {
        method: 'PATCH',
        body: JSON.stringify({ fullName, included }),
      }),
    githubSuggestionAction: (id: string, action: 'save' | 'dismiss' | 'restore') =>
      apiFetch<{ success: boolean; status: string; museTask: string }>(
        `/suggestions/github/suggestions/${encodeURIComponent(id)}/${action}`,
        { method: 'POST' },
      ),
    discover: () => apiFetch<{ success: boolean; message: string }>('/suggestions/discover', { method: 'POST' }),
    implement: (id: string) =>
      apiFetch<{ success: boolean; goalId: string }>(`/suggestions/${id}/implement`, { method: 'POST' }),
    dismiss: (id: string, reason?: string) =>
      apiFetch<{ success: boolean }>(`/suggestions/${id}/dismiss`, {
        method: 'POST',
        body: JSON.stringify({ reason }),
      }),
  },

  system: {
    get: () => apiFetch<{ settings: Record<string, string> }>('/settings/system'),
    update: (data: { autonomy_level?: string }) =>
      apiFetch<{ ok: boolean }>('/settings/system', { method: 'PUT', body: JSON.stringify(data) }),
  },

  salesOps: {
    /** Fetch the current spend, outreach, campaign, and pipeline summary. */
    overview: () => apiFetch<SalesOpsOverview>('/sales-ops/overview'),
    /** Structured disposition/appointment records from outbound calls.
     *  upcoming=true narrows to booked appointments not yet in the past. */
    callOutcomes: (params?: { upcoming?: boolean; limit?: number }) => {
      const qs = new URLSearchParams();
      if (params?.upcoming) qs.set('upcoming', 'true');
      if (params?.limit) qs.set('limit', String(params.limit));
      const query = qs.toString();
      return apiFetch<{ outcomes: CallOutcome[] }>(`/sales-ops/call-outcomes${query ? `?${query}` : ''}`);
    },
    /** Every owned phone line with busy/idle state, plus the main-lamp rollup. */
    lines: () => apiFetch<PhoneLinesResponse>('/sales-ops/lines'),
    /** Call audio as a Blob (fresh signed Telnyx link resolved server-side). */
    recordingBlob: (callId: string) => apiFetchBlob(`/sales-ops/calls/${encodeURIComponent(callId)}/recording`),
    /** Full transcript + summary for one call. */
    transcript: (callId: string) =>
      apiFetch<CallTranscript>(`/sales-ops/calls/${encodeURIComponent(callId)}/transcript`),
    /** Place one operator-initiated outbound call. */
    placeCall: (body: SalesOpsCallRequest) =>
      apiFetch<SalesOpsCallResult>('/sales-ops/call', { method: 'POST', body: JSON.stringify(body) }),
    /** Launch autonomous sales work for a pipeline, campaign, or lead. */
    automate: (body: SalesOpsAutomateRequest) =>
      apiFetch<SalesOpsAutomateResult>('/sales-ops/automate', { method: 'POST', body: JSON.stringify(body) }),
    /** One row per SMS conversation, most recent first. */
    smsThreads: () => apiFetch<SmsThreadSummary[]>('/sales-ops/sms/threads'),
    /** The full two-way thread with one contact number. */
    smsThread: (number: string) =>
      apiFetch<SmsMessage[]>(`/sales-ops/sms/threads/${encodeURIComponent(number)}`),
    /** Send one operator-initiated outbound SMS immediately. */
    sendSms: (body: { toNumber: string; body: string }) =>
      apiFetch<SmsSendResult>('/sales-ops/sms/send', { method: 'POST', body: JSON.stringify(body) }),
  },

  salesFloor: {
    floor: () => apiFetch<SalesFloorSnapshot>('/sales-ops/floor'),
    playbooks: () => apiFetch<{ playbooks: SalesPlaybookSummary[] }>('/sales-ops/playbooks'),
    preview: () => apiFetch<RehearsalPreview>('/sales-ops/rehearsal/preview'),
    rehearse: () => apiFetch<RehearsalResult>('/sales-ops/rehearsal', { method: 'POST' }),
    rehearseLead: (leadId: string) =>
      apiFetch<RehearsalResult & { leadId?: string; leadCompany?: string }>(`/sales-ops/rehearsal/lead/${encodeURIComponent(leadId)}`, { method: 'POST' }),
    savePolicy: (body: OutboundPolicyInput) =>
      apiFetch<{ policy: OutboundPolicyView }>('/sales-ops/outbound-policy', { method: 'PUT', body: JSON.stringify(body) }),
    killSwitch: (on: boolean) =>
      apiFetch<{ killSwitch: boolean }>('/sales-ops/kill-switch', { method: 'POST', body: JSON.stringify({ on }) }),
    dismissSuggestion: (fingerprint: string) =>
      apiFetch<{ ok: boolean }>('/sales-ops/suggestions/dismiss', { method: 'POST', body: JSON.stringify({ fingerprint }) }),
  },

  callBridge: {
    /** Dial the operator; the customer is dialed once they answer.
     *  autoJoinAi puts the AI on the bridge muted, listening, before the
     *  customer is even rung. topic is the operator's briefing for the AI. */
    start: (body: {
      /** Optional: omit to use the saved default operator line. */
      operatorNumber?: string;
      customerNumber: string;
      fromNumber?: string;
      assistantLine?: string;
      assistantId?: string;
      topic?: string;
      autoJoinAi?: boolean;
    }) =>
      apiFetch<{ id: string; status: string; error?: string }>('/call-bridge/start', {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    /** Poll the live status of a call bridge session. */
    status: (id: string) => apiFetch<CallBridgeSession>(`/call-bridge/${encodeURIComponent(id)}`),
    /** Put the AI on an already-active call. It joins MUTED and listening;
     *  pass unmute: true to hand it the call at the same moment. */
    bringInAi: (id: string, unmute = false) =>
      apiFetch<{ ok: boolean; status: string; aiMuted?: boolean; error?: string }>(
        `/call-bridge/${encodeURIComponent(id)}/bring-in-ai`,
        { method: 'POST', body: JSON.stringify({ unmute }) },
      ),
    /** Hand the call to the AI: unmute its leg so the other party hears it. */
    takeover: (id: string) =>
      apiFetch<{ ok: boolean; status: string; aiMuted?: boolean; error?: string }>(
        `/call-bridge/${encodeURIComponent(id)}/takeover`,
        { method: 'POST' },
      ),
    /** Take the call back: mute the AI's leg again, it keeps listening. */
    handBack: (id: string) =>
      apiFetch<{ ok: boolean; status: string; aiMuted?: boolean; error?: string }>(
        `/call-bridge/${encodeURIComponent(id)}/hand-back`,
        { method: 'POST' },
      ),
    /** Press digits on the live call — to get past an auto attendant. */
    dtmf: (id: string, digits: string, target: 'customer' | 'ai' | 'operator' = 'customer') =>
      apiFetch<{ ok: boolean; target: string; digits: string; error?: string }>(
        `/call-bridge/${encodeURIComponent(id)}/dtmf`,
        { method: 'POST', body: JSON.stringify({ digits, target }) },
      ),
    /** Mute/unmute the operator's own leg: listen without being heard. */
    operatorMute: (id: string, muted: boolean) =>
      apiFetch<{ ok: boolean; operatorMuted: boolean; error?: string }>(
        `/call-bridge/${encodeURIComponent(id)}/operator-mute`,
        { method: 'POST', body: JSON.stringify({ muted }) },
      ),
    join: (id: string, role: 'monitor' | 'whisper' | 'barge') =>
      apiFetch<{ ok: boolean; role: string; error?: string }>(`/call-bridge/${encodeURIComponent(id)}/join`, {
        method: 'POST',
        body: JSON.stringify({ role }),
      }),
    coach: (id: string, note: string) =>
      apiFetch<{ ok: boolean }>(`/call-bridge/${encodeURIComponent(id)}/coach`, {
        method: 'POST',
        body: JSON.stringify({ note }),
      }),
    /** APEX AI Dialer: selectable AI participants (Marcus, Hank, Jason, …). */
    dialerParticipants: () =>
      apiFetch<{ participants: Array<{ id: string; displayName: string; voice: string }>; callerId: string }>(
        '/call-bridge/dialer/participants',
      ),
    marcusRehearsal: () => apiFetch<{ status: string; callId: string | null }>('/call-bridge/dialer/marcus-rehearsal', { method: 'POST' }),
    /** APEX AI Dialer: the selected AI calls the operator first from 0065 and waits for his go. */
    dialerStart: (body: { operatorNumber?: string; targetNumber: string; participant: string; tone?: 'compassionate' | 'professional'; topic?: string }) =>
      apiFetch<{ id: string; status: string; participant?: string; error?: string }>('/call-bridge/dialer/start', {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    dialerGo: (id: string) =>
      apiFetch<{ ok: boolean; status: string; error?: string }>(`/call-bridge/${encodeURIComponent(id)}/go`, { method: 'POST' }),
    dialerDirection: (id: string, direction: string) =>
      apiFetch<{ ok: boolean; directions: string[]; deliveredToAi: boolean; error?: string }>(
        `/call-bridge/${encodeURIComponent(id)}/direction`,
        { method: 'POST', body: JSON.stringify({ direction }) },
      ),
    dialerNotes: (id: string) =>
      apiFetch<{ id: string; participant: string | null; transcript: string; directions: string[] }>(
        `/call-bridge/${encodeURIComponent(id)}/notes`,
      ),
    /** Hang up every leg of the session. */
    end: (id: string) => apiFetch<{ ok: boolean; status: string }>(`/call-bridge/${encodeURIComponent(id)}/end`, { method: 'POST' }),
    /** The operator's saved dial settings: their own default line and the
     *  recurring customer numbers, so a takeover call needs no typing. */
    dialSettings: () => apiFetch<DialSettings>('/call-bridge/dial-settings'),
    updateDialSettings: (body: { defaultOperatorNumber?: string; savedNumbers?: SavedDialNumber[] }) =>
      apiFetch<DialSettings>('/call-bridge/dial-settings', { method: 'PATCH', body: JSON.stringify(body) }),
    /** Recent bridge calls for the live call monitor (newest first). */
    sessions: () => apiFetch<{ sessions: LiveSessionSummary[] }>('/call-bridge/sessions'),
  },

  missions: {
    list: (params?: { status?: string; projectId?: string; limit?: number; offset?: number }) => {
      const qs = new URLSearchParams();
      if (params?.status) qs.set('status', params.status);
      if (params?.projectId) qs.set('projectId', params.projectId);
      if (params?.limit) qs.set('limit', String(params.limit));
      if (params?.offset) qs.set('offset', String(params.offset));
      const query = qs.toString();
      return apiFetch<MissionListResponse>(`/missions${query ? `?${query}` : ''}`);
    },
    get: (missionId: string) =>
      apiFetch<MissionDetail>(`/missions/${encodeURIComponent(missionId)}`),
    create: (data: CreateMissionRequest) =>
      apiFetch<CreateMissionResponse>('/missions', { method: 'POST', body: JSON.stringify(data) }),
    pause: (missionId: string, reason?: string) =>
      apiFetch<MissionActionResponse>(`/missions/${encodeURIComponent(missionId)}/pause`, {
        method: 'POST',
        body: JSON.stringify({ reason }),
      }),
    resume: (missionId: string, reason?: string) =>
      apiFetch<MissionActionResponse>(`/missions/${encodeURIComponent(missionId)}/resume`, {
        method: 'POST',
        body: JSON.stringify({ reason }),
      }),
    cancel: (missionId: string, reason: string) =>
      apiFetch<MissionActionResponse>(`/missions/${encodeURIComponent(missionId)}/cancel`, {
        method: 'POST',
        body: JSON.stringify({ reason }),
      }),
    submit: (missionId: string, reason?: string) =>
      apiFetch<MissionActionResponse>(`/missions/${encodeURIComponent(missionId)}/submit`, {
        method: 'POST',
        body: JSON.stringify({ reason }),
      }),
    budgetExhaust: (missionId: string, spentCents: number) =>
      apiFetch<MissionActionResponse>(`/missions/${encodeURIComponent(missionId)}/budget-exhaust`, {
        method: 'POST',
        body: JSON.stringify({ spentCents }),
      }),
    start: (missionId: string, reason?: string) =>
      apiFetch<MissionActionResponse>(`/missions/${encodeURIComponent(missionId)}/start`, {
        method: 'POST',
        body: JSON.stringify({ reason }),
      }),
    budgetIncrease: (missionId: string, newBudgetCents: number, approvedBy?: string) =>
      apiFetch<MissionActionResponse>(`/missions/${encodeURIComponent(missionId)}/budget-increase`, {
        method: 'POST',
        body: JSON.stringify({ newBudgetCents, approvedBy }),
      }),
    update: (missionId: string, data: { title?: string; deadlineAt?: string; budgetCents?: number; allowedChannels?: string[] }) =>
      apiFetch<UpdateMissionResponse>(`/missions/${encodeURIComponent(missionId)}`, {
        method: 'PATCH',
        body: JSON.stringify(data),
      }),
    stats: () => apiFetch<MissionStats>('/missions/stats'),
  },

  outboundCampaigns: {
    list: () => apiFetch<{ campaigns: Array<{ id: string; name: string; status: string; killSwitch: boolean }> }>('/outbound-campaigns'),
    meta: () => apiFetch<{ fields: string[]; states: string[]; allPartyConsentStates: string[]; defaultAllowedStates: string[]; aiDisclosureDefaults: Record<string, boolean>; defaults: unknown }>('/outbound-campaigns/meta'),
    voices: () => apiFetch<{ voices: Array<{ provider: string; id: string; name: string; preview: boolean }> }>('/outbound-campaigns/voices'),
    previewVoice: async (body: { voiceId: string; text: string; speed: number; emotion: string; volume: number }) => {
      const token = localStorage.getItem('apex_token');
      const operatorSession = localStorage.getItem('apex_operator_session');
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (token) headers.Authorization = `Bearer ${token}`;
      if (operatorSession) headers['X-Apex-Operator-Session'] = operatorSession;
      const res = await fetch('/api/outbound-campaigns/voices/preview', { method: 'POST', headers, body: JSON.stringify(body) });
      if (!res.ok) throw new Error('Voice preview failed');
      return res.blob();
    },
    create: (name: string) => apiFetch<{ campaign: { id: string; name: string; status: string } }>('/outbound-campaigns', { method: 'POST', body: JSON.stringify({ name }) }),
    get: (id: string) => apiFetch<{
      campaign: { id: string; name: string; status: string; killSwitch: boolean; config: any };
      leads: Array<Record<string, any>>;
      live: Array<Record<string, any>>;
      recent: Array<Record<string, any>>;
      events: Array<{ id: string; kind: string; message: string; createdAt: string }>;
      funnel: { dialed: number; answered: number; pickupHangup: number; voicemail: number; voicemailLeft: number; voicemailNoMessage: number; minutesToday: number; reachedDecisionMaker: number; interested: number; quoteSent: number; closed: number; rates: Record<string, number | null> };
      agents: Array<{ agentId: string; spokenName: string; dialed: number; answered: number; testCalls: number }>;
    }>(`/outbound-campaigns/${encodeURIComponent(id)}`),
    patch: (id: string, body: unknown) => apiFetch(`/outbound-campaigns/${encodeURIComponent(id)}`, { method: 'PATCH', body: JSON.stringify(body) }),
    previewImport: (id: string, csv: string, mapping: Record<string, string | null>) =>
      apiFetch<{ headers: string[]; mapping: Record<string, string | null>; sample: unknown[]; total: number }>(`/outbound-campaigns/${encodeURIComponent(id)}/import/preview`, { method: 'POST', body: JSON.stringify({ csv, mapping }) }),
    importCsv: (id: string, csv: string, mapping: Record<string, string | null>) =>
      apiFetch<{ imported: number; duplicates: number; invalid: number; flagged: number }>(`/outbound-campaigns/${encodeURIComponent(id)}/import`, { method: 'POST', body: JSON.stringify({ csv, mapping }) }),
    start: (id: string) => apiFetch(`/outbound-campaigns/${encodeURIComponent(id)}/start`, { method: 'POST' }),
    pause: (id: string) => apiFetch(`/outbound-campaigns/${encodeURIComponent(id)}/pause`, { method: 'POST' }),
    resume: (id: string) => apiFetch(`/outbound-campaigns/${encodeURIComponent(id)}/resume`, { method: 'POST' }),
    kill: (id: string, on: boolean) => apiFetch(`/outbound-campaigns/${encodeURIComponent(id)}/kill`, { method: 'POST', body: JSON.stringify({ on }) }),
    testCall: (id: string, phone: string, leadId: string) => apiFetch(`/outbound-campaigns/${encodeURIComponent(id)}/test-call`, { method: 'POST', body: JSON.stringify({ phone, leadId }) }),
    join: (id: string, callId: string, role: 'monitor' | 'whisper' | 'barge') =>
      apiFetch(`/outbound-campaigns/${encodeURIComponent(id)}/calls/${encodeURIComponent(callId)}/join`, { method: 'POST', body: JSON.stringify({ role }) }),
    mute: (id: string, callId: string, muted: boolean) =>
      apiFetch<{ ok: boolean; callId: string; muted: boolean; audioStopConfirmed: boolean }>(`/outbound-campaigns/${encodeURIComponent(id)}/calls/${encodeURIComponent(callId)}/mute`, { method: 'POST', body: JSON.stringify({ muted }) }),
    takeover: (id: string, callId: string) =>
      apiFetch(`/outbound-campaigns/${encodeURIComponent(id)}/calls/${encodeURIComponent(callId)}/takeover`, { method: 'POST' }),
  },
};

// ─── Sales Ops Types ───────────────────────────────────────────────────────

export interface SalesOpsSpend {
  day: string;
  persistence: string;
  spentUsd: number;
  capUsd: number;
  releasedUsd: number;
  remainingUsd: number;
  pacingEnabled: boolean;
  state: string;
  resumeAt: string | null;
  projectedUsd: number | null;
  providers: Array<{ provider: string; spentUsd: number }>;
}

/** One outbound call's structured outcome — mirrors lib/db/src/schema.ts's
 *  callOutcomes table. appointmentAt is the parsed UTC instant (null if the
 *  AI's date/time could not be resolved); the *Raw fields are what it
 *  actually said, kept even when parsing failed so nothing is silently lost. */
export interface CallOutcome {
  id: string;
  callId: string;
  leadId: string | null;
  customerNumber: string;
  customerName: string | null;
  disposition: 'appointment_booked' | 'qualified' | 'callback_requested' | 'not_interested' | 'dnc' | 'voicemail' | 'no_answer' | 'no_decision' | 'failed_to_dial';
  appointmentAt: string | null;
  appointmentDateRaw: string | null;
  appointmentTimeRaw: string | null;
  appointmentTimezoneRaw: string | null;
  contactEmail: string | null;
  objection: string | null;
  nextAction: string | null;
  summary: string | null;
  transcript: string | null;
  endedReason: string | null;
  costUsd: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface PhoneLineStatus {
  number: string;
  label: string;
  kind: 'outbound-sales' | 'inbound' | 'voice';
  busy: boolean;
  current: {
    direction: 'inbound' | 'outbound';
    remoteNumber: string | null;
    remoteName: string | null;
    callId: string | null;
    source: string;
    startedAt: string;
    seconds: number;
  } | null;
}

export interface PhoneLinesResponse {
  lines: PhoneLineStatus[];
  unlisted: Array<{ number: string; startedAt: string }>;
  anyBusy: boolean;
  busyCount: number;
  checkedAt: string;
}

export interface CallTranscript {
  callId: string;
  customerName: string | null;
  customerNumber: string;
  disposition: string;
  summary: string | null;
  transcript: string | null;
  endedReason: string | null;
  createdAt: string;
}

export interface SalesOpsOverview {
  generatedAt: string;
  autonomyLevel: string;
  autonomyPresets: Array<{ id: string; label: string }>;
  spend: SalesOpsSpend;
  calls: {
    placedToday: number;
    placedTotal: number;
    completedToday: number;
    completedTotal: number;
    checkoutLinksTotal: number;
    spendTodayUsd: number;
    spendTotalUsd: number;
  };
  emails: {
    sentToday: number;
    total: number;
    byStatus: Record<string, number>;
  };
  leads: {
    total: number;
    byStatus: Record<string, number>;
  };
  campaigns: {
    leadRunning: number;
    emailRunning: number;
  };
  runningCost: {
    todayUsd: number;
    llmSpendTodayUsd: number;
    callSpendTodayUsd: number;
    projectedLlmUsd: number | null;
    dailyCapUsd: number;
  };
}

export interface SalesOpsCallRequest {
  customerNumber: string;
  customerName?: string;
  assistantPrompt?: string;
  firstMessage?: string;
  leadId?: string;
}

export interface SalesOpsCallResult {
  success?: boolean;
  error?: string;
  callId?: string;
  [key: string]: unknown;
}

export interface SalesOpsAutomateRequest {
  autonomyLevel?: string;
  target: { type: 'lead' | 'campaign' | 'pipeline'; id?: string };
}

export interface SalesOpsAutomateResult {
  ok: boolean;
  goalId: string;
  autonomyLevel: string | null;
  target: { type: string; id: string | null };
  message: string;
}

export interface SmsThreadSummary {
  counterpartyNumber: string;
  body: string;
  direction: 'inbound' | 'outbound';
  status: string;
  createdAt: string;
}

export interface SmsMessage {
  id: string;
  direction: 'inbound' | 'outbound';
  counterpartyNumber: string;
  fromNumber: string;
  toNumber: string;
  body: string;
  status: string;
  providerId: string | null;
  errorMessage: string | null;
  createdByAgentId: string | null;
  createdAt: string;
}

export interface SmsSendResult {
  success: boolean;
  id?: string;
  error?: string;
}

export type CallBridgeStatus =
  | 'awaiting_go'
  | 'dialing_operator'
  | 'dialing_customer'
  | 'active'
  | 'ai_dialing'
  | 'ai_joined'
  | 'ended'
  | 'failed';

export type SavedDialNumber = { label: string; number: string };
export interface DialSettings {
  /** The operator's own line, dialed first; ships defaulted to their cell. */
  defaultOperatorNumber: string;
  /** Recurring customer numbers, pickable instead of typed. */
  savedNumbers: SavedDialNumber[];
  /** The lines the takeover may be pointed at, straight from the server's
   *  approved list, so the operator picks one instead of typing a number the
   *  API would reject with "not an approved AI line". */
  approvedAiLines: string[];
}
/** A row in the live call monitor. */
export interface LiveSessionSummary {
  id: string;
  status: CallBridgeStatus;
  operatorNumber: string;
  customerNumber: string;
  assistantTopic?: string | null;
  aiMuted?: boolean | null;
  fromNumber?: string | null;
  createdAt: string;
  updatedAt?: string;
  lastError?: string | null;
}

export interface CallBridgeSession {
  id: string;
  status: CallBridgeStatus;
  operatorNumber: string;
  customerNumber: string;
  conferenceName: string;
  operatorCallControlId: string | null;
  customerCallControlId: string | null;
  aiCallControlId: string | null;
  /** True while the AI's conference leg is muted: on the call, listening,
   *  not yet handed the conversation. */
  aiMuted?: boolean;
  aiAutoJoin?: boolean;
  aiTakeoverAt?: string | null;
  /** The line the AI answers on, the assistant armed for this call, and what
   *  the operator told it the call is about. */
  assistantLine?: string | null;
  assistantId?: string | null;
  assistantTopic?: string | null;
  /** Caller ID every leg of this session dials from. */
  fromNumber?: string | null;
  lastError: string | null;
  sessionMode?: string;
  buyerName?: string | null;
  transcriptTail?: string | null;
  coachNote?: string | null;
  operatorJoinRole?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface OutboundPolicyView {
  mode: 'off' | 'rehearsal_only' | 'capped_live';
  killSwitch: boolean;
  rehearsalEmail: string | null;
  rehearsalPhone: string | null;
  personaName: string | null;
  personaCompany: string | null;
  personaIndustry: string | null;
  personaCity: string | null;
  dailyEmailCap: number;
  dailyCallCap: number;
  sendWindowStartHour: number;
  sendWindowEndHour: number;
  timezone: string;
  postalAddress: string | null;
  unsubscribeEmail: string | null;
}

export type OutboundPolicyInput = Partial<OutboundPolicyView>;

export interface SalesPlaybookSummary {
  id: string;
  version: number;
  name: string;
  summary: string;
  subject: string;
  text: string;
}

export interface RehearsalPreview {
  playbookId: string;
  version: number;
  subject: string;
  body: string;
  firstMessage: string;
  missing: string[];
  profileComplete: boolean;
}

export interface RehearsalResult {
  email?: { success: boolean; status?: string; error?: string; providerId?: string };
  call?: { success?: boolean; id?: string; callId?: string; error?: string; awaitingSafeguard?: boolean; sendJobId?: string | null };
  playbookId?: string;
  version?: number;
  /** True when the phone call is sitting in Pending sends and has not been dialed. */
  awaitingSafeguard?: boolean;
  sendJobId?: string | null;
  error?: string;
}

export interface SalesFloorSuggestion {
  fingerprint: string;
  title: string;
  detail: string;
  action: 'sell-to-me' | 'open-email' | 'listen' | 'resume-outbound' | 'review-imported';
  actionRef?: string;
}

export interface SalesFloorSnapshot {
  policy: OutboundPolicyView;
  worker: { status: string; ageMs: number | null; stale: boolean };
  calls: Array<{
    id: string;
    status: string;
    sessionMode: string;
    buyerName: string | null;
    customerNumber: string;
    operatorJoinRole: string | null;
    transcriptTail: string | null;
    coachNote: string | null;
    lastError: string | null;
    updatedAt: string;
    joinable: boolean;
  }>;
  emails: Array<{
    id: string;
    toEmail: string;
    subject: string;
    status: string;
    errorMessage: string | null;
    createdAt: string;
  }>;
  suggestions: SalesFloorSuggestion[];
}

export interface LeadImportResult {
  preview: Array<{ action: string; reason: string; lead: { companyName: string; contactEmail: string | null; contactPhone: string | null } }>;
  counts: { created: number; updated: number; skipped: number };
  committed: boolean;
  written?: number;
}

// ─── Types ────────────────────────────────────────────────────────────────────

export interface Task {
  id: string;
  goalId: string | null;
  parentTaskId: string | null;
  title: string;
  description: string;
  status: string;
  priority: number;
  assignedAgentId: string | null;
  createdByAgentId: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  result: string | null;
  errorMessage: string | null;
}

export interface Agent {
  id: string;
  name: string;
  role: string;
  tier: number;
  parentId: string | null;
  status: string;
  liveStatus?: string;
  model: string;
  provider: string;
  lastActiveAt: string | null;
  concurrency?: number;
  maxIterations?: number;
  metadata?: Record<string, unknown> | null;
}

export interface Memory {
  id: string;
  agentId: string;
  scope: string;
  key: string;
  value: string;
  importance: number;
  tags: string[] | null;
  createdAt: string;
}

export interface LogEntry {
  id: number;
  agentId: string | null;
  taskId: string | null;
  level: string;
  message: string;
  data?: Record<string, unknown> | null;
  timestamp: string;
}

export type ApprovalKind = 'approval' | 'escalation' | 'all';

export interface ApprovalDecisionPacket {
  action: string;
  why: string;
  evidence: string[];
  blastRadius: string;
  rollback: string;
  recommendation: 'approve' | 'reject' | 'review';
  hardGated: boolean;
  eligibleForAutonomy: boolean;
  batchKey: string;
}

export interface Approval {
  id: string;
  taskId: string;
  agentId: string;
  toolName: string;
  toolArgs: Record<string, unknown>;
  reason: string;
  status: string;
  createdAt: string;
  /** 'approval' = a gated tool call, an agent is blocked.
   *  'escalation' = escalate_to_human, a message asking for a decision. */
  kind?: string;
  /** How many times this same escalation has been re-raised. */
  occurrences?: number;
  lastOccurredAt?: string | null;
  packet?: ApprovalDecisionPacket;
}

export interface ProjectRow {
  id: string;
  name: string;
  repository: string | null;
  purpose: string;
  priority: string;
  status: string;
  autonomyLevel: string;
  autoapproveTools: string[];
  createdAt: string;
  updatedAt: string;
}

export interface AutonomyPolicyCatalog {
  autonomyModes: string[];
  eligibleTools: string[];
  hardGatedTools: string[];
  defaultApexAllowlist: string[];
}

export interface CampaignIcp {
  industries: string[];
  cities: string[];
  notes?: string;
}

/** Lead search paused because every search source APEX can use is down. */
export interface CampaignSearchPause {
  /** True while waiting; false while the single test search is due. */
  paused: boolean;
  resumeAt: string;
  since: string;
  pauses: number;
  unavailable: Array<{ source: string; reason: string | null }>;
  summary: string;
}

export interface CampaignProgress {
  campaignId: string;
  name: string;
  status: string;
  /** What to render. 'stalled' is derived from lastProgressAt, not stored —
   *  a campaign whose runner died still reads as 'running' in the table.
   *  'waiting_for_search' means every search source is unavailable and the
   *  runner is waiting; see searchPause. */
  displayStatus: string;
  searchPause?: CampaignSearchPause | null;
  targetLeads: number;
  leadsSaved: number;
  /** Usable qualified leads (countUsableCampaignLeads). Prefer this over leadsSaved. */
  usableQualified?: number;
  /** Sum of segment.saved — raw rows stored for this campaign. */
  rawSaved?: number;
  leadProgress: number;
  segmentsTotal: number;
  segmentsDone: number;
  segmentsFailed: number;
  segmentsRemaining: number;
  coverage: number;
  duplicatesSkipped: number;
  /** null until a segment completes — never a fabricated zero. */
  yieldPerSegment: number | null;
  etaMs: number | null;
  lastProgressAt: string | null;
  startedAt: string | null;
  completedAt: string | null;
}

export interface CampaignSegment {
  id: string;
  campaignId: string;
  industry: string;
  city: string;
  status: string;
  found: number;
  saved: number;
  duplicates: number;
  attempts: number;
  lastError: string | null;
}

export interface EmailCampaignProgress {
  campaignId: string;
  name: string;
  status: string;
  leadCampaignId: string | null;
  goalId: string | null;
  totalTargets: number;
  sentCount: number;
  failedCount: number;
  percentComplete: number;
  queued: number;
  sent: number;
  delivered: number;
  opened: number;
  clicked: number;
  bounced: number;
  complained: number;
  failed: number;
  suppressed: number;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  lastProgressAt: string | null;
}

export interface EmailSendRow {
  id: string;
  campaignId: string | null;
  leadId: string | null;
  toEmail: string;
  toName: string | null;
  subject: string;
  body: string | null;
  status: string;
  errorMessage: string | null;
  sentAt: string | null;
  deliveredAt: string | null;
  openedAt: string | null;
  clickedAt: string | null;
  bouncedAt: string | null;
  complainedAt: string | null;
  createdAt: string;
}

export interface ToolInfo {
  name: string;
  description: string;
  requiresApproval: boolean;
}

// ─── Health Types ─────────────────────────────────────────────────────────────

export interface ComponentCheck {
  status: 'healthy' | 'degraded' | 'critical';
  detail: string;
  ms?: number;
}

export interface HealthReport {
  overall: 'healthy' | 'degraded' | 'critical';
  checks: Record<string, ComponentCheck>;
  timestamp: string;
}

export interface ComponentHealthRow {
  component: string;
  status: string;
  detail: string | null;
  lastCheckTime: string;
  consecutiveFailures: number;
}

export interface HealthAlert {
  id: string;
  rule: string;
  severity: 'warning' | 'critical';
  message: string;
  component: string;
  firedAt: string;
  acknowledgedAt?: string;
}

export interface AlertSummary {
  total: number;
  critical: number;
  warning: number;
  acknowledged: number;
}

// ─── Job Types ────────────────────────────────────────────────────────────────

export interface CalendarAgendaItem {
  id: string;
  kind: 'event' | 'hold' | 'google';
  title: string;
  start: string;
  end: string;
  startLabel: string;
  endLabel: string;
  status: string;
  agentId: string | null;
  agentName: string | null;
  color: string | null;
  googleColorId: string | null;
  contactId: string | null;
  contactName: string | null;
  meetingUrl: string | null;
  inviteStage: string | null;
}

export interface CalendarTimelineRow {
  id: string;
  kind: string;
  actorName: string;
  actorKind: string;
  occurredAt: string;
  timezone: string;
  summary: string;
  meetingId: string | null;
}

export interface CalendarWorkingWindow {
  day: number;
  start: string;
  end: string;
}

export interface CalendarSettingsPayload {
  timezone: string;
  workingHours: CalendarWorkingWindow[];
  bufferBeforeMinutes: number;
  bufferAfterMinutes: number;
  noBookBlocks: Array<{ id: string; start: string; end: string; label?: string }>;
  maxMeetingsPerDay: number;
  minimumNoticeMinutes: number;
  holdMinutes: number;
  slotMinutes: number;
  busyCalendarIds: string[];
  bookingCalendarId: string | null;
  agentColors: Record<string, { hex: string; googleColorId: string }>;
  operatorDisplayName: string;
}

export interface CalendarConnectionStatus {
  googleConnected: boolean;
  googleAccountEmail: string | null;
  calConfigured: boolean;
  calWebhookSecretSet: boolean;
  oauthConfigured: boolean;
  redirectUriConfigured: boolean;
  busyCalendarIds: string[];
  busyCalendarSource: 'configured' | 'primary-fallback';
  timezone: string;
  bookingCalendarId: string;
  appointmentSchedules: 'manual-fallback';
}

export interface ScheduledJobRow {
  id: string;
  name: string;
  jobType: string;
  cronExpression: string | null;
  scheduledAt: string | null;
  enabled: boolean;
  targetAgentId: string | null;
  payload: Record<string, unknown> | null;
  priority: number;
  status: string;
  retryCount: number;
  maxRetries: number;
  error: string | null;
  nextRunAt: string | null;
  lastRunAt: string | null;
  missedRuns: number;
  catchUpMode: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface JobExecutionRow {
  id: number;
  jobId: string;
  executionId: string;
  startedAt: string;
  completedAt: string | null;
  durationMs: number | null;
  status: string;
  output: string | null;
  error: string | null;
}

// ─── Artifact Types (durable artifact store) ──────────────────────────────────

export interface ArtifactRow {
  id: string;
  taskId: string | null;
  projectId: string | null;
  objectName: string;
  fileName: string;
  mimeType: string | null;
  sizeBytes: number;
  sha256: string | null;
  publicUrl: string | null;
  kind: string;
  createdAt: string;
}

// ─── Learning Types ───────────────────────────────────────────────────────────

export interface TaskOutcomeRow {
  id: number;
  taskId: string;
  agentId: string;
  role: string;
  durationMs: number;
  success: boolean;
  qualityScore: number;
  toolExecutions: number;
  llmCalls: number;
  iterations: number;
  requiredApprovals: number;
  errorType: string | null;
  complexity: number;
  satisfactionMetric: number;
  tags: string[] | null;
  recordedAt: string;
}

export interface LearningInsightRow {
  id: string;
  insightType: 'pattern' | 'improvement' | 'warning';
  title: string;
  description: string;
  confidence: number;
  evidence: Record<string, unknown> | null;
  applied: boolean;
  createdAt: string;
  expiresAt: string | null;
}

export interface StrategyRecommendationRow {
  id: string;
  recommendationType: string;
  title: string;
  text: string;
  expectedImpact: string;
  confidence: number;
  status: 'pending' | 'approved' | 'rejected' | 'applied' | 'superseded';
  reviewedAt: string | null;
  reviewerNote: string | null;
  createdAt: string;
  fingerprint: string | null;
  occurrences: number;
  lastObservedAt: string;
  supersededById: string | null;
  duplicateCount: number;
}

export interface PaginatedStrategyRecommendations {
  items: StrategyRecommendationRow[];
  pagination: { page: number; pageSize: number; total: number; totalPages: number };
}

export interface StrategyCleanupSummary {
  dryRun: boolean;
  totalRowsExamined: number;
  semanticGroupsFound: number;
  canonicalRecordsRetained: number;
  pendingDuplicatesSuperseded: number;
  unsafeConcurrencyItemsRejected: number;
  pendingCountBefore: number;
  pendingCountAfter: number;
  uniquePendingForReview: Array<{ id: string; title: string; fingerprint: string }>;
}

export interface PerformanceBaselineRow {
  metricName: string;
  baselineValue: number;
  measurementWindow: string;
  sampleSize: number;
  validUntil: string | null;
  updatedAt: string;
}

// ─── CI/CD Types ──────────────────────────────────────────────────────────────

export interface PipelineRunRow {
  id: string;
  repo: string;
  branch: string;
  commitSha: string | null;
  status: string;
  triggerType: string;
  startedAt: string;
  completedAt: string | null;
  durationMs: number | null;
  error: string | null;
}

export interface TestRunReportRow {
  id: number;
  runId: string;
  totalTests: number;
  passed: number;
  failed: number;
  skipped: number;
  durationMs: number;
  coveragePct: number | null;
  testReport: Record<string, unknown> | null;
  recordedAt: string;
}

export interface LintRunReportRow {
  id: number;
  runId: string;
  totalFiles: number;
  errors: number;
  warnings: number;
  lintReport: Record<string, unknown> | null;
  recordedAt: string;
}

export interface DeploymentRow {
  id: string;
  runId: string | null;
  environment: string;
  platform: string;
  deploymentUrl: string | null;
  status: string;
  rolledBack: boolean;
  error: string | null;
  deployedAt: string;
}

export interface BuildResultRow {
  runId: string;
  success: boolean;
  durationMs: number;
  output: string;
  error?: string;
}

export interface CicdStatusSummary {
  latestRun: PipelineRunRow | null;
  latestTest: TestRunReportRow | null;
  latestLint: LintRunReportRow | null;
  deployments: DeploymentRow[];
}

// ─── MultiApp & Predictive Types ──────────────────────────────────────────────

export interface ApplicationRow {
  id: string;
  name: string;
  repoUrl: string;
  status: string;
  healthScore: number;
  lastSyncAt: string;
  createdAt: string;
}

export interface PredictiveForecastRow {
  id: string;
  metricName: string;
  forecastValue: number;
  confidence: number;
  window: string;
  createdAt: string;
}

export interface RiskAssessmentRow {
  id: string;
  target: string;
  riskLevel: string;
  details: string;
  createdAt: string;
}

// ─── Leads Types ───────────────────────────────────────────────────────────

export interface ResearchedLead {
  id: string;
  companyName: string;
  website: string | null;
  industry: string | null;
  city: string | null;
  decisionMakerName: string | null;
  contactEmail: string | null;
  contactPhone: string | null;
  contactSourceUrl: string | null;
  contactResearchStatus: 'pending' | 'partial' | 'complete' | 'unavailable';
  contactResearchedAt: string | null;
  source: string | null;
  enrichment: Record<string, unknown> | null;
  fitReason: string;
  outreachAngle: string | null;
  status: string;
  pipelineState: 'DISCOVERED' | 'BASIC_ENRICHMENT' | 'CONTACT_FOUND' | 'QUALIFIED' | 'DEEP_RESEARCH' | 'CAMPAIGN_READY';
  pipelineStateChangedAt: string | null;
  discoveredAt: string | null;
  basicEnrichedAt: string | null;
  contactFoundAt: string | null;
  qualifiedAt: string | null;
  deepResearchedAt: string | null;
  campaignReadyAt: string | null;
  qualificationScore: number | null;
  campaignDraft: Record<string, unknown> | null;
  pipelineMetadata: Record<string, unknown> | null;
  researchedByAgentId: string;
  createdAt: string;
}

export interface LeadStats {
  /** @deprecated Alias of contactReady. Prefer the explicit field names. */
  total: number;
  contactReady: number;
  rawCandidates: number;
  uniqueCompanies: number;
  uniqueDomains: number;
  pendingOrUnverified: number;
  rejected: number;
  usableQualified: number;
  byStatus: { new: number; contacted: number; qualified: number; rejected: number };
  byPipelineState: Record<string, number>;
  byIndustry: Record<string, number>;
}

export interface TerritoryExclusivity {
  id: string;
  name: string;
  exclusivityType: 'industry' | 'territory';
  industry: string | null;
  geographyType: 'zip' | 'county' | 'metro' | 'dma' | 'radius' | 'custom';
  geographyValue: string;
  geographyDefinition: Record<string, unknown>;
  status: 'available' | 'reserved' | 'sold' | 'released';
  reservedForCompany: string | null;
  reservedByLeadId: string | null;
  soldToCompany: string | null;
  ownerContact: string | null;
  effectiveAt: string | null;
  expiresAt: string | null;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface SuggestionRow {
  id: string;
  title: string;
  description: string;
  projectId: string | null;
  projectName: string;
  source: string;
  category: 'product_growth' | 'revenue' | 'efficiency' | 'reliability' | 'user_experience' | 'security' | 'prompt_improvement' | 'cost_optimization' | 'automation' | 'distribution' | 'consolidation' | 'self_improvement';
  impact: 'high' | 'medium' | 'low';
  difficulty: 'easy' | 'medium' | 'hard';
  rationale: string;
  evidence: Record<string, unknown>;
  proposedPlan: Record<string, unknown>;
  confidence: number;
  novelty: number;
  valueScore: number;
  occurrences: number;
  lastSeenAt: string;
  goalTitle: string;
  goalDescription: string;
  goalPriority: number;
}

export interface GitHubRepoReviewRow {
  fullName: string;
  htmlUrl: string;
  isPrivate: boolean;
  defaultBranch: string;
  included: boolean;
  reviewedAt: string | null;
  openPullRequestsChecked: boolean;
  openPullRequestCount: number | null;
  defaultBranchChecked: boolean;
}

export interface GitHubSuggestionRow {
  id: string;
  repoFullName: string;
  repoIsPrivate: boolean;
  title: string;
  change: string;
  whyItMatters: string;
  firstStep: string;
  effort: 'small' | 'medium' | 'large';
  confidence: number;
  status: 'proposed' | 'saved' | 'dismissed';
  evidence: Array<{ label: string; url: string }>;
  reviewedAt: string | null;
  museTask?: string;
}

export interface GitHubSuggestionsResponse {
  connected: boolean;
  lastReviewAt: string | null;
  repos: GitHubRepoReviewRow[];
  topOpportunities: GitHubSuggestionRow[];
  smallerImprovements: GitHubSuggestionRow[];
  saved: GitHubSuggestionRow[];
}

export interface SuggestionsResponse {
  suggestions: SuggestionRow[];
  background: {
    runningWithoutDashboard: boolean;
    activeProjectLoops: number;
    totalProjectLoops: number;
    coreJobs: Array<{
      id: string;
      name: string;
      jobType: string;
      enabled: boolean;
      status: string;
      nextRunAt: string | null;
    }>;
  };
}

// ─── Workforce accountability (overhaul Phase 5) ─────────────────────────────

export interface WorkforceAgentRow {
  id: string;
  name: string;
  role: string;
  tier: number;
  tierLabel: string;
  parentId: string | null;
  status: string;
  runs: number;
  outputs: number;
  zeroOutputRuns: number;
  consecutiveZero: number;
  paused: boolean;
  pauseMinutes: number;
  costMicros: number;
  paidCostMicros: number;
  tokens: number;
  counters: Record<string, number>;
  lastOutputAt: string | null;
  lastArtifact: string | null;
  outputPerDollar: number | null;
  yesterday: { outputs: number; costMicros: number; paidCostMicros: number };
}

export interface WorkforceOverview {
  workforce: WorkforceAgentRow[];
  tiers: Array<{ tier: number; label: string; agents: number }>;
  zeroOutputTasks: Array<{
    taskId: string;
    title: string;
    status: string;
    assignedAgentId: string | null;
    completedAt: string | null;
    reason: string;
  }>;
  burn: Record<string, unknown>;
  totals: { outputs: number; zeroOutputRuns: number; paidCostMicros: number };
}

export interface WorkforceActivityItem {
  at: string;
  agentId: string;
  headline: string;
  detail: string;
  kind: 'output' | 'zero_output' | 'delegation';
}

export interface WorkforceDelegation {
  id: string;
  parentTaskId: string | null;
  childTaskId: string | null;
  fromAgentId: string;
  toAgentId: string;
  objective: string | null;
  acceptanceCheck: string;
  status: string;
  evidenceRef: string | null;
  createdAt: string;
}

export interface PracticePitchPlan {
  leadId: string;
  companyName: string;
  destination: 'operator_rehearsal_phone';
  simulation: {
    buyerName: string;
    companyName: string;
    industry: string;
    city: string;
    outreachAngle: string;
    openingLine: string;
    qualifyingQuestions: string[];
    objectionDrills: string[];
  };
  guardrails: string[];
  scorecard: Array<{ key: string; label: string }>;
  requiresExplicitClick: true;
  autoDial: false;
}
