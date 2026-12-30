import { pgTable, text, integer, real, timestamp, jsonb, boolean, serial, uniqueIndex, index, primaryKey } from 'drizzle-orm/pg-core';
import { relations, sql } from 'drizzle-orm';

// ─── Agents ──────────────────────────────────────────────────────────────────

export const agents = pgTable('agents', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  role: text('role').notNull(), // CEO | CTO | COO | LEAD_DEV | FRONTEND | BACKEND | DEVOPS | QA | RESEARCH | DOCS | OPS
  tier: integer('tier').notNull().default(0), // 0=CEO, 1=CTO/COO, 2=Lead, 3=Specialist
  parentId: text('parent_id'),
  status: text('status').notNull().default('idle'), // idle | thinking | acting | blocked | done | error
  systemPrompt: text('system_prompt').notNull(),
  model: text('model').notNull().default('gpt-4o'),
  provider: text('provider').notNull().default('openai'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  lastActiveAt: timestamp('last_active_at', { withTimezone: true, mode: 'date' }),
  metadata: jsonb('metadata').$type<Record<string, unknown>>(),
});

// ─── Projects (registry) ───────────────────────────────────────────────────
//
// Added 2026-07-18 as part of the Apex reframe: Apex is the autonomous
// operating system for ALL of Don's ventures, not just BuildMyBot. Every
// project Apex can operate on gets a row here. goals.projectId (nullable,
// added below) scopes a goal to one of these — null means "not yet scoped"
// (legacy/ungrouped goals), not "global/none".

export const projects = pgTable('projects', {
  id: text('id').primaryKey(), // slug, e.g. 'buildmybot', 'aria', 'codeforge-v2'
  name: text('name').notNull(),
  repository: text('repository'), // e.g. 'patriotnewsactivism/buildmybot2'
  purpose: text('purpose').notNull(),
  priority: text('priority').notNull().default('normal'), // critical | high | normal | low
  status: text('status').notNull().default('active'), // active | paused | archived
  autonomyLevel: text('autonomy_level').notNull().default('supervisor'), // manual | assisted | supervisor | full_autonomous | experimental
  // Autonomy-mode approval policy (Phase 5 of the autonomous-execution
  // scheduler): an empty array means "no tool is ever auto-approved"; only
  // tools listed here AND in the project's autonomy mode may skip the human
  // approval gate. Tools in the hard-gated set are never auto-approvable no
  // matter what this array contains (see approval-policy.ts).
  autoapproveTools: jsonb('autoapprove_tools').$type<string[]>().notNull().default([]),
  metadata: jsonb('metadata').$type<Record<string, unknown>>(),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

// ─── Goals ───────────────────────────────────────────────────────────────────

export const goals = pgTable('goals', {
  id: text('id').primaryKey(),
  projectId: text('project_id'), // FK -> projects.id, nullable for legacy/ungrouped goals
  title: text('title').notNull(),
  description: text('description').notNull(),
  status: text('status').notNull().default('active'), // active | paused | completed | cancelled
  priority: integer('priority').notNull().default(5), // 1 (highest) – 10 (lowest)
  assignedAgentId: text('assigned_agent_id'), // always CEO
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true, mode: 'date' }),
  result: text('result'),
  // Structured ingest payload (APEX-Stream events and similar). Nullable so
  // existing goals stay valid; writers that need a source reference store it here.
  context: jsonb('context').$type<Record<string, unknown>>(),
});

// ─── Tasks ────────────────────────────────────────────────────────────────────

export const tasks = pgTable('tasks', {
  id: text('id').primaryKey(),
  goalId: text('goal_id'),
  parentTaskId: text('parent_task_id'),
  title: text('title').notNull(),
  description: text('description').notNull(),
  status: text('status').notNull().default('pending'), // pending | in_progress | blocked | awaiting_approval | done | failed | cancelled
  priority: integer('priority').notNull().default(5),
  assignedAgentId: text('assigned_agent_id'),
  createdByAgentId: text('created_by_agent_id'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  startedAt: timestamp('started_at', { withTimezone: true, mode: 'date' }),
  completedAt: timestamp('completed_at', { withTimezone: true, mode: 'date' }),
  dueAt: timestamp('due_at', { withTimezone: true, mode: 'date' }),
  nextRetryAt: timestamp('next_retry_at', { withTimezone: true, mode: 'date' }),
  leasedAt: timestamp('leased_at', { withTimezone: true, mode: 'date' }),
  retryCount: integer('retry_count').notNull().default(0),
  maxRetries: integer('max_retries').notNull().default(3),
  result: text('result'),
  errorMessage: text('error_message'),
  context: jsonb('context').$type<Record<string, unknown>>(),
  // Durable artifact links (object store URLs) produced while completing this
  // task. Populated best-effort from TaskResult.artifacts — never a failure
  // path. Added 2026-09-06 with the durable artifact store (Phase 1).
  resultArtifacts: jsonb('result_artifacts').$type<string[]>(),
}, (t) => ({
  // Prevents duplicate task delegation: two workers racing on the same (goal, title, agent)
  // tuple can't both insert — one gets DO NOTHING. Partial (WHERE goal_id IS NOT NULL)
  // because goal_id is nullable for ad-hoc tasks. Enforced by the migration in client.ts.
  delegationUniq: uniqueIndex('tasks_delegation_unique').on(t.goalId, t.title, t.assignedAgentId).where(sql`goal_id IS NOT NULL`),
}));

// ─── Approvals ────────────────────────────────────────────────────────────────

export const approvals = pgTable('approvals', {
  id: text('id').primaryKey(),
  taskId: text('task_id').notNull(),
  agentId: text('agent_id').notNull(),
  toolName: text('tool_name').notNull(),
  toolArgs: jsonb('tool_args').$type<Record<string, unknown>>().notNull(),
  reason: text('reason').notNull(), // why agent wants to run this tool
  status: text('status').notNull().default('pending'), // pending | approved | rejected | stale
  reviewedAt: timestamp('reviewed_at', { withTimezone: true, mode: 'date' }),
  reviewerNote: text('reviewer_note'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  // ── Added 2026-08-22 ──────────────────────────────────────────────────────
  // This table carried two unrelated things under one status='pending' filter:
  // genuine per-tool approval gates (runShell, create_pull_request, …) and
  // escalate_to_human, which is not gated at all — it writes a row here as the
  // "tell Don" channel. Nothing drained the escalations, so 8,683 of them
  // buried the 16 real gated calls and made the queue unusable for its actual
  // job. `kind` separates the two so each can be listed and handled on its own
  // terms.
  kind: text('kind').notNull().default('approval'), // approval | escalation
  // Stable identity for a repeated escalation: same agent, same goal, same
  // subject. Agents re-raise the same blocker every shift, and 8,683 rows were
  // overwhelmingly a handful of complaints repeated — so a repeat bumps
  // `occurrences` on the open row instead of inserting another one. The count
  // is worth keeping: "this blocked me 340 times" is louder than 340 rows.
  dedupeKey: text('dedupe_key'),
  occurrences: integer('occurrences').notNull().default(1),
  lastOccurredAt: timestamp('last_occurred_at', { withTimezone: true, mode: 'date' }),
});

// ─── Memory ───────────────────────────────────────────────────────────────────

export const memories = pgTable('memories', {
  id: text('id').primaryKey(),
  agentId: text('agent_id').notNull(),
  scope: text('scope').notNull().default('agent'), // agent | project | global
  key: text('key').notNull(),
  value: text('value').notNull(),
  embedding: jsonb('embedding').$type<number[]>(),
  importance: real('importance').notNull().default(0.5), // 0.0 – 1.0
  tags: jsonb('tags').$type<string[]>(),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }),
});

// ─── Logs ─────────────────────────────────────────────────────────────────────

export const logs = pgTable('logs', {
  id: serial('id').primaryKey(),
  agentId: text('agent_id'),
  taskId: text('task_id'),
  goalId: text('goal_id'),
  level: text('level').notNull().default('info'), // debug | info | warn | error | thinking | acting
  message: text('message').notNull(),
  data: jsonb('data').$type<Record<string, unknown>>(),
  timestamp: timestamp('timestamp', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

// ─── Messages (inter-agent) ───────────────────────────────────────────────────

export const messages = pgTable('messages', {
  id: text('id').primaryKey(),
  fromAgentId: text('from_agent_id').notNull(),
  toAgentId: text('to_agent_id').notNull(),
  subject: text('subject').notNull(),
  body: text('body').notNull(),
  replyToId: text('reply_to_id'),
  read: boolean('read').notNull().default(false),
  // Idempotency key: prevents duplicate message inserts on agent retry.
  // Format: "${fromAgentId}:${toAgentId}:${subject}:${taskId}". Nullable for
  // messages sent before this column was added. Unique via partial index in migration.
  idempotencyKey: text('idempotency_key'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
}, (table) => ({
  idempotencyKeyUniq: uniqueIndex('messages_idempotency_key_unique')
    .on(table.idempotencyKey)
    .where(sql`idempotency_key IS NOT NULL`),
}));

// ─── Researched Leads (Lead Research Agent output) ────────────────────────────

export const researchedLeads = pgTable('researched_leads', {
  id: text('id').primaryKey(),
  companyName: text('company_name').notNull(),
  website: text('website'), // used for de-dup checks
  industry: text('industry'),
  city: text('city'),
  decisionMakerName: text('decision_maker_name'),
  contactEmail: text('contact_email'),
  contactPhone: text('contact_phone'),
  contactSourceUrl: text('contact_source_url'),
  contactResearchStatus: text('contact_research_status').notNull().default('pending'), // pending | partial | complete | unavailable | imported
  title: text('title'),
  linkedinUrl: text('linkedin_url'),
  employeeCount: integer('employee_count'),
  source: text('source'),
  enrichment: jsonb('enrichment').$type<Record<string, unknown>>(),
  contactResearchedAt: timestamp('contact_researched_at', { withTimezone: true, mode: 'date' }),
  fitReason: text('fit_reason').notNull(), // why it matches the ICP pain point
  outreachAngle: text('outreach_angle'),
  // Source-preserving enrichment that does not belong in the legacy flat lead columns.
  // Keeps imported title/address/social/services/coverage/source details available
  // without splitting the existing campaign contact fields into parallel columns.
  enrichmentData: jsonb('enrichment_data').$type<Record<string, unknown>>(),
  status: text('status').notNull().default('new'), // new | contacted | qualified | rejected | pushed_to_buildmybot
  // Streaming acquisition lifecycle. Kept separate from `status`, which is
  // still the sales/outreach status used by existing email/call flows.
  pipelineState: text('pipeline_state').notNull().default('DISCOVERED'), // DISCOVERED | BASIC_ENRICHMENT | CONTACT_FOUND | QUALIFIED | DEEP_RESEARCH | CAMPAIGN_READY
  pipelineStateChangedAt: timestamp('pipeline_state_changed_at', { withTimezone: true, mode: 'date' }),
  pipelineLeaseExpiresAt: timestamp('pipeline_lease_expires_at', { withTimezone: true, mode: 'date' }),
  discoveredAt: timestamp('discovered_at', { withTimezone: true, mode: 'date' }),
  basicEnrichedAt: timestamp('basic_enriched_at', { withTimezone: true, mode: 'date' }),
  contactFoundAt: timestamp('contact_found_at', { withTimezone: true, mode: 'date' }),
  qualifiedAt: timestamp('qualified_at', { withTimezone: true, mode: 'date' }),
  deepResearchedAt: timestamp('deep_researched_at', { withTimezone: true, mode: 'date' }),
  campaignReadyAt: timestamp('campaign_ready_at', { withTimezone: true, mode: 'date' }),
  researchCacheKey: text('research_cache_key'),
  qualificationScore: integer('qualification_score'),
  campaignDraft: jsonb('campaign_draft').$type<Record<string, unknown>>(),
  pipelineMetadata: jsonb('pipeline_metadata').$type<Record<string, unknown>>(),
  researchedByAgentId: text('researched_by_agent_id').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  // Which campaign produced this lead. Nullable: the 4,722 rows that predate
  // campaigns keep NULL, and ad-hoc agent research still works without one.
  campaignId: text('campaign_id'),
  campaignSegmentId: text('campaign_segment_id'),
  // NOTE (2026-09-08): outbound email/call outreach (email_sends,
  // make_outbound_call) deliberately reuses the existing contactEmail/
  // contactPhone fields above (from the contact-enrichment work, PR #124)
  // instead of adding a second, parallel email/phone pair — those already
  // hold exactly this data, populated by the Lead Researcher's mandatory
  // contact-research step, and duplicating them would just split the same
  // information across two columns for no reason.
});

// ─── Lead Campaigns ───────────────────────────────────────────────────────────
//
// A bounded, resumable, observable lead hunt. Before this (2026-08-22),
// "go find leads" meant submitting a goal and hoping: no target count, no
// territory worklist, no progress percentage, no campaign id on the lead row,
// and no way to pause. 4,722 leads had accumulated with no way to say which
// brief produced them or whether any brief had finished.

export const leadCampaigns = pgTable('lead_campaigns', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  goalId: text('goal_id'),        // the goal that spawned it, if any
  projectId: text('project_id'),  // whose pipeline this feeds, e.g. 'buildmybot'
  icp: jsonb('icp').$type<{ industries: string[]; cities: string[]; notes?: string }>().notNull(),
  targetLeads: integer('target_leads').notNull().default(100),
  // running | paused | completed | completed_short | cancelled | failed
  //
  // completed_short is deliberately distinct from completed: it means the
  // territory was fully worked and still came up under target. Collapsing the
  // two would let a campaign that found 40 of 200 report the same state as one
  // that found all 200.
  status: text('status').notNull().default('running'),
  pushToBuildmybot: boolean('push_to_buildmybot').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  startedAt: timestamp('started_at', { withTimezone: true, mode: 'date' }),
  completedAt: timestamp('completed_at', { withTimezone: true, mode: 'date' }),
  // Stall detection reads this, not createdAt: a campaign whose runner died is
  // still 'running' in the table and would otherwise look healthy forever.
  lastProgressAt: timestamp('last_progress_at', { withTimezone: true, mode: 'date' }),
  createdByAgentId: text('created_by_agent_id'),
  result: text('result'),
});

// One (industry x city) cell — the unit of work AND the unit of progress.
// A real table rather than a jsonb array on the campaign so several researcher
// agents can claim segments concurrently under a lease, the way tasks already
// do (see recoverStaleLeasedTasks in api-server/src/index.ts).
export const campaignSegments = pgTable('campaign_segments', {
  id: text('id').primaryKey(),
  campaignId: text('campaign_id').notNull(),
  industry: text('industry').notNull(),
  city: text('city').notNull(),
  subcategory: text('subcategory').notNull().default('primary'),
  searchIntent: text('search_intent').notNull().default('directory'),
  query: text('query'),
  // pending | in_progress | done | exhausted | failed
  // 'exhausted' means the directory genuinely had nothing new left here —
  // distinct from 'failed', which means the attempt itself broke.
  status: text('status').notNull().default('pending'),
  found: integer('found').notNull().default(0),
  saved: integer('saved').notNull().default(0),
  duplicates: integer('duplicates').notNull().default(0),
  attempts: integer('attempts').notNull().default(0),
  maxAttempts: integer('max_attempts').notNull().default(3),
  leasedAt: timestamp('leased_at', { withTimezone: true, mode: 'date' }),
  lastError: text('last_error'),
  startedAt: timestamp('started_at', { withTimezone: true, mode: 'date' }),
  completedAt: timestamp('completed_at', { withTimezone: true, mode: 'date' }),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
}, (t) => ({
  // A campaign must never enqueue the same sharded territory twice.
  shardUniq: uniqueIndex('campaign_segments_shard_unique').on(t.campaignId, t.industry, t.city, t.subcategory, t.searchIntent),
}));

// Reusable company/domain/contact research cache. Lead sourcing can display a
// row immediately, then hydrate it from prior work without waiting for fresh
// deep research.
export const leadResearchCache = pgTable('lead_research_cache', {
  cacheKey: text('cache_key').primaryKey(),
  normalizedDomain: text('normalized_domain'),
  companyName: text('company_name'),
  website: text('website'),
  industry: text('industry'),
  city: text('city'),
  basicEnrichment: jsonb('basic_enrichment').$type<Record<string, unknown>>(),
  contactResearch: jsonb('contact_research').$type<Record<string, unknown>>(),
  qualification: jsonb('qualification').$type<Record<string, unknown>>(),
  deepResearch: jsonb('deep_research').$type<Record<string, unknown>>(),
  campaignDraft: jsonb('campaign_draft').$type<Record<string, unknown>>(),
  hitCount: integer('hit_count').notNull().default(0),
  expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
}, (t) => ({
  domainIdx: index('lead_research_cache_domain_idx').on(t.normalizedDomain),
}));

// Persistent provider-search cache. This is intentionally separate from
// lead_research_cache: it caches expensive discovery API responses by query,
// so a future campaign can reuse already-paid-for Tavily/Brave/directory work
// while still running the downstream lead de-dup/enrichment pipeline normally.
export const leadSearchCache = pgTable('lead_search_cache', {
  cacheKey: text('cache_key').primaryKey(),
  cacheKind: text('cache_kind').notNull(), // directory | web_fast
  normalizedQuery: text('normalized_query').notNull(),
  requestFingerprint: jsonb('request_fingerprint').$type<Record<string, unknown>>().notNull().default({}),
  provider: text('provider'),
  payload: jsonb('payload').$type<Record<string, unknown>>().notNull(),
  resultCount: integer('result_count').notNull().default(0),
  hitCount: integer('hit_count').notNull().default(0),
  lastHitAt: timestamp('last_hit_at', { withTimezone: true, mode: 'date' }),
  expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
}, (t) => ({
  queryIdx: index('lead_search_cache_query_idx').on(t.cacheKind, t.normalizedQuery),
  expiryIdx: index('lead_search_cache_expiry_idx').on(t.expiresAt),
}));

export const territoryExclusivity = pgTable('territory_exclusivity', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  exclusivityType: text('exclusivity_type').notNull(), // industry | territory
  industry: text('industry'),
  geographyType: text('geography_type').notNull(), // zip | county | metro | dma | radius | custom
  geographyValue: text('geography_value').notNull(),
  geographyDefinition: jsonb('geography_definition').$type<Record<string, unknown>>().notNull().default({}),
  status: text('status').notNull().default('available'), // available | reserved | sold | released
  reservedForCompany: text('reserved_for_company'),
  reservedByLeadId: text('reserved_by_lead_id'),
  soldToCompany: text('sold_to_company'),
  ownerContact: text('owner_contact'),
  effectiveAt: timestamp('effective_at', { withTimezone: true, mode: 'date' }),
  expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }),
  notes: text('notes'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
}, (t) => ({
  lookupIdx: index('territory_exclusivity_lookup_idx').on(t.exclusivityType, t.industry, t.geographyType, t.geographyValue, t.status),
}));

// ─── Task Checkpoints (durable audit log for resumable execution) ───────────
//
// Added for the autonomous-OS upgrade (Phase 2): a checkpoint's RESUMABLE
// state (the actual conversation history) lives on tasks.context.checkpoint —
// it must be read/replaced atomically with the task row it belongs to. This
// table is the separate, append-only AUDIT half: one row per checkpoint ever
// written, so "checkpoints created" / "tasks resumed" survive process
// restarts and are queryable historically for the autonomy dashboard (Phase
// 8) without deserializing every task's context blob.

export const taskCheckpoints = pgTable('task_checkpoints', {
  id: text('id').primaryKey(),
  taskId: text('task_id').notNull(),
  executionId: text('execution_id').notNull(),
  goalId: text('goal_id'),
  agentId: text('agent_id').notNull(),
  reason: text('reason').notNull(), // soft_deadline | approval_yield | manual
  iterationsUsed: integer('iterations_used').notNull().default(0),
  toolExecutions: integer('tool_executions').notNull().default(0),
  yieldCount: integer('yield_count').notNull().default(1),
  workingSummary: text('working_summary'),
  // Set when a later execution actually resumed from this checkpoint (as
  // opposed to the task being cancelled/reassigned instead). Distinguishes
  // "checkpoints created" from "checkpoints actually resumed" on the dashboard.
  resumedAt: timestamp('resumed_at', { withTimezone: true, mode: 'date' }),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

// ─── Worker Heartbeats (durable cross-process liveness) ──────────────────────
//
// Added for the autonomous-OS upgrade (Phase 5). getWorkforceLiveness() in
// runtime-health.ts is process-local: the HTTP control-plane process cannot
// see whether a separately deployed `start:worker` process (ADR-011 Path B)
// is alive, and the worker process has no health endpoint of its own. This
// table is the durable, cross-process answer — every runtime (HTTP server or
// standalone worker) upserts one row per process instance on a short interval,
// and /health reads this table so "the web server answers" is never confused
// with "an autonomous worker is actually making progress".

export const workerHeartbeats = pgTable('worker_heartbeats', {
  // Stable per-process-lifetime id (regenerated on every process start).
  workerId: text('worker_id').primaryKey(),
  // 'http' (control-plane process, may or may not also run agent loops) or
  // 'worker' (dedicated start:worker runtime).
  kind: text('kind').notNull(),
  buildSha: text('build_sha').notNull().default('unknown'),
  startedAt: timestamp('started_at', { withTimezone: true, mode: 'date' }).notNull(),
  lastHeartbeatAt: timestamp('last_heartbeat_at', { withTimezone: true, mode: 'date' }).notNull(),
  agentCount: integer('agent_count').notNull().default(0),
  aliveAgentCount: integer('alive_agent_count').notNull().default(0),
  currentTaskId: text('current_task_id'),
  currentTaskStartedAt: timestamp('current_task_started_at', { withTimezone: true, mode: 'date' }),
  lastCompletedTaskId: text('last_completed_task_id'),
  lastCompletedTaskAt: timestamp('last_completed_task_at', { withTimezone: true, mode: 'date' }),
  schedulerHeartbeatAt: timestamp('scheduler_heartbeat_at', { withTimezone: true, mode: 'date' }),
  lastError: text('last_error'),
  status: text('status').notNull().default('starting'), // starting | running | draining | stopped
});

// ─── Email Campaigns (outbound email via Resend, 2026-09-06) ──────────────────
//
// Deliberately mirrors the lead_campaigns pattern above rather than inventing
// a new shape: targets are enqueued as emailSends rows up front (status
// 'queued'), and a batch tool works through them a slice at a time under
// approval — so a bulk send can be paused, resumed, or watched for a bounce/
// complaint spike exactly the way a lead campaign can be paused mid-territory.
// This is APEX's own outreach layer; it is independent of BuildMyBot's
// customer-facing product (see BUSINESS_PROFILE.md) and of Vapi calling below.

export const emailCampaigns = pgTable('email_campaigns', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  // The lead-research campaign these targets were pulled from, if any. Nullable:
  // an email campaign can also target an explicit, hand-picked list of leads.
  leadCampaignId: text('lead_campaign_id'),
  goalId: text('goal_id'),
  subjectTemplate: text('subject_template').notNull(),
  // May contain {{companyName}} / {{outreachAngle}} merge fields, resolved per
  // recipient at send time from the sourcing researched_leads row.
  bodyTemplate: text('body_template').notNull(),
  // draft | running | paused | completed | cancelled
  status: text('status').notNull().default('draft'),
  totalTargets: integer('total_targets').notNull().default(0),
  sentCount: integer('sent_count').notNull().default(0),
  failedCount: integer('failed_count').notNull().default(0),
  createdByAgentId: text('created_by_agent_id'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  startedAt: timestamp('started_at', { withTimezone: true, mode: 'date' }),
  completedAt: timestamp('completed_at', { withTimezone: true, mode: 'date' }),
  // Stall detection reads this, same convention as lead_campaigns.
  lastProgressAt: timestamp('last_progress_at', { withTimezone: true, mode: 'date' }),
  result: text('result'),
});

// One outbound email, whether sent ad hoc via send_email or enqueued by an
// email campaign. A row is written BEFORE the Resend API call so a crash
// mid-send still leaves an honest 'queued'/'failed' record instead of silence.
// providerId (Resend's own email id) is filled in on acceptance and is what
// the Resend webhook uses to correlate delivery/bounce/open/click events back
// to a row — never trusting recipient/campaign identity out of the webhook body.
export const emailSends = pgTable('email_sends', {
  id: text('id').primaryKey(),
  campaignId: text('campaign_id'), // email_campaigns.id — nullable for one-off sends
  leadId: text('lead_id'), // researched_leads.id, when the recipient is a lead
  toEmail: text('to_email').notNull(),
  toName: text('to_name'),
  subject: text('subject').notNull(),
  // Resolved HTML body, merge fields already applied. Nullable: rows queued
  // before this column existed have none, and one-off send_email calls with
  // no template still populate it. Stored at queue time (not just at send)
  // so an operator can preview exactly what a campaign will send before ever
  // approving send_email_campaign_batch, not only audit it afterward.
  body: text('body'),
  // queued | sent | delivered | opened | clicked | bounced | complained | failed | suppressed
  status: text('status').notNull().default('queued'),
  providerId: text('provider_id'),
  errorMessage: text('error_message'),
  sentAt: timestamp('sent_at', { withTimezone: true, mode: 'date' }),
  deliveredAt: timestamp('delivered_at', { withTimezone: true, mode: 'date' }),
  openedAt: timestamp('opened_at', { withTimezone: true, mode: 'date' }),
  clickedAt: timestamp('clicked_at', { withTimezone: true, mode: 'date' }),
  bouncedAt: timestamp('bounced_at', { withTimezone: true, mode: 'date' }),
  complainedAt: timestamp('complained_at', { withTimezone: true, mode: 'date' }),
  createdByAgentId: text('created_by_agent_id'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
}, (table) => ({
  campaignIdx: index('email_sends_campaign_idx').on(table.campaignId, table.status),
  // Partial: rows not yet accepted by Resend have no providerId yet.
  providerIdUniq: uniqueIndex('email_sends_provider_id_unique')
    .on(table.providerId)
    .where(sql`provider_id IS NOT NULL`),
}));

// Permanent do-not-email list, checked before every send. A bounce or spam
// complaint on any send adds the address here automatically via the Resend
// webhook, so a bad address or an annoyed prospect can never be re-emailed by
// a later campaign. 'manual' rows are added deliberately (add_email_suppression).
export const emailSuppressions = pgTable('email_suppressions', {
  email: text('email').primaryKey(),
  reason: text('reason').notNull(), // bounced | complained | unsubscribed | manual
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

// ─── SMS (Telnyx front-desk number) ───────────────────────────────────────────
//
// One row per message, either direction, keyed for thread lookup by
// counterpartyNumber — always the OTHER party's E.164 number regardless of
// whether this row is inbound or outbound, so `WHERE counterparty_number = X
// ORDER BY created_at` returns the full two-way conversation with one contact.
export const smsMessages = pgTable('sms_messages', {
  id: text('id').primaryKey(),
  direction: text('direction').notNull(), // 'inbound' | 'outbound'
  counterpartyNumber: text('counterparty_number').notNull(), // thread key — the other party's number
  fromNumber: text('from_number').notNull(),
  toNumber: text('to_number').notNull(),
  body: text('body').notNull(),
  status: text('status').notNull().default('queued'), // queued | sent | failed | received
  providerId: text('provider_id'), // Telnyx message id, when Telnyx accepted an outbound send
  errorMessage: text('error_message'),
  createdByAgentId: text('created_by_agent_id'), // 'operator' for a manual send, an agent id for AI-sent
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
}, (table) => ({
  threadIdx: index('sms_messages_thread_idx').on(table.counterpartyNumber, table.createdAt),
}));

// ─── Call bridge sessions (operator call + live AI takeover) ─────────────────
//
// Bridges an operator's own phone with a customer's via a Telnyx conference,
// so the operator can talk directly, then optionally bring the Apex Front
// Desk AI assistant in as a third live participant. Three call legs, tracked
// by their Telnyx call_control_id as each answers (see call-bridge.ts):
// operator dialed first, customer dialed once the operator answers (so they
// never ring into an empty conference), AI dialed later on demand by
// re-dialing the Front Desk number itself — reusing the same inbound
// connection -> AI Assistant routing built for real front-desk calls, rather
// than an unconfirmed "dial straight into an assistant" API.
export const callBridgeSessions = pgTable('call_bridge_sessions', {
  id: text('id').primaryKey(),
  // dialing_operator | dialing_customer | active | ai_dialing | ai_joined | ended | failed
  status: text('status').notNull().default('dialing_operator'),
  operatorNumber: text('operator_number').notNull(),
  customerNumber: text('customer_number').notNull(),
  conferenceName: text('conference_name').notNull(),
  operatorCallControlId: text('operator_call_control_id'),
  customerCallControlId: text('customer_call_control_id'),
  aiCallControlId: text('ai_call_control_id'),
  // The AI joins the conference MUTED and listens; unmuting is the operator's
  // explicit hand-over. Attaching the assistant to the customer's already
  // conferenced leg instead (ai_assistant_start on customer_call_control_id)
  // ends the assistant's conversation about a second after it starts and
  // nobody on the bridge hears it — see the Call Bridge comment block.
  aiMuted: boolean('ai_muted').notNull().default(true),
  // Dial the AI's listening leg alongside the operator, before the customer is
  // even rung, so it has heard the whole conversation by the time it is asked
  // to take over.
  aiAutoJoin: boolean('ai_auto_join').notNull().default(false),
  // Which assistant is armed for this call, which line it answers on, and what
  // the operator told it the call is about.
  assistantId: text('assistant_id'),
  assistantLine: text('assistant_line'),
  assistantTopic: text('assistant_topic'),
  // The caller ID every leg of this session dials from.
  fromNumber: text('from_number'),
  aiTakeoverAt: timestamp('ai_takeover_at', { withTimezone: true, mode: 'date' }),
  lastError: text('last_error'),
  createdByAgentId: text('created_by_agent_id'), // 'operator'
  // operator_first dials the operator, then the customer. ai_first dials the
  // buyer and attaches the sales assistant; the operator joins later.
  sessionMode: text('session_mode').notNull().default('operator_first'),
  leadId: text('lead_id'),
  playbookId: text('playbook_id'),
  buyerName: text('buyer_name'),
  assistantGreeting: text('assistant_greeting'),
  assistantInstructions: text('assistant_instructions'),
  transcriptTail: text('transcript_tail'),
  coachNote: text('coach_note'),
  operatorJoinRole: text('operator_join_role'),
  followUpSent: boolean('follow_up_sent').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

// ─── Outbound Call Outcomes ───────────────────────────────────────────────────
//
// Structured capture for what an outbound AI call (make_outbound_call)
// actually produced. Before this, the only record was one free-text line in
// `logs` -- readable in a stream, but not queryable: no disposition to filter
// by, no appointment datetime a dashboard could list, no next action a human
// could act on without re-reading a transcript.
//
// One row per call, upserted on call_id from two independent write paths that
// can arrive in either order:
//
//   1. record_meeting_outcome -- a function the AI assistant calls mid-call,
//      the moment the prospect states an outcome, while it is still known
//      precisely. This is the path that can set disposition/appointment.
//   2. end-of-call-report -- always fires when the call ends, regardless of
//      whether the AI ever called the function above (voicemail, hang-up, no
//      answer never give it the chance). Fills in transcript/cost/endedReason
//      and, only when no row exists yet, a conservative fallback disposition.
export const callOutcomes = pgTable('call_outcomes', {
  id: text('id').primaryKey(),
  callId: text('call_id').notNull(),
  leadId: text('lead_id'),
  customerNumber: text('customer_number').notNull(),
  customerName: text('customer_name'),
  // appointment_booked | callback_requested | not_interested | voicemail | no_answer | no_decision | failed_to_dial
  // failed_to_dial is written by make_outbound_call itself, synchronously, the
  // moment Vapi rejects the call request (bad payload, auth, config) -- before
  // any of the other values, which all require the call to have actually
  // connected to Vapi and either run or been reported on by webhook.
  //
  // Fundraising calls (Marcus, call_kind='fundraising') share this table so
  // Sales Ops sees them, with their own dispositions (donation_pledged |
  // donation_made | callback_requested | not_interested | no_decision | dnc)
  // and the pledge/VIP fields below. Filter by call_kind (or
  // created_by_agent_id='apex-marcus-fundraising') to keep them distinct
  // from sales outcomes.
  disposition: text('disposition').notNull().default('no_decision'),
  // 'sales' | 'fundraising'. Sales rows predate the column and keep 'sales'.
  callKind: text('call_kind').notNull().default('sales'),
  // Pledged or donated amount in USD, when the donor stated one. Null when
  // the disposition carries no amount (callback, not interested, DNC).
  pledgeAmountUsd: real('pledge_amount_usd'),
  // Whether the donor accepted the 6-month VIP access offer. Null when the
  // offer was not discussed or the donor did not answer it.
  vipOfferAccepted: boolean('vip_offer_accepted'),
  // Parsed best-effort from the AI's structured date/time/timezone into a real
  // instant (see zonedTimeToUtc in vapi.ts). Null when disposition isn't
  // appointment_booked, or when the fields given could not be parsed -- the
  // raw fields below are never blanked just because parsing failed.
  appointmentAt: timestamp('appointment_at', { withTimezone: true, mode: 'date' }),
  appointmentDateRaw: text('appointment_date_raw'),
  appointmentTimeRaw: text('appointment_time_raw'),
  appointmentTimezoneRaw: text('appointment_timezone_raw'),
  contactEmail: text('contact_email'),
  objection: text('objection'),
  nextAction: text('next_action'),
  summary: text('summary'),
  transcript: text('transcript'),
  endedReason: text('ended_reason'),
  costUsd: real('cost_usd'),
  createdByAgentId: text('created_by_agent_id'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
}, (table) => ({
  callIdUniq: uniqueIndex('call_outcomes_call_id_unique').on(table.callId),
}));

// ─── Phone-line activity (drives the Sales Ops line lamps) ────────────────────
export const lineCalls = pgTable('line_calls', {
  id: text('id').primaryKey(),
  lineNumber: text('line_number').notNull(),
  // outbound | inbound
  direction: text('direction').notNull().default('outbound'),
  remoteNumber: text('remote_number'),
  remoteName: text('remote_name'),
  callId: text('call_id'),
  source: text('source').notNull().default('unknown'),
  startedAt: timestamp('started_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  endedAt: timestamp('ended_at', { withTimezone: true, mode: 'date' }),
  endReason: text('end_reason'),
});

// ─── Live Voice Chat (browser mic call with Apex, packages/api-server/src/live-voice.ts) ──
//
// Before this, the transcript rendered in QuickChat.tsx lived only in React
// state -- closing the tab or refreshing the page lost the entire
// conversation, with no way to ever look back at what was said or decided on
// a call. One session row per browser call; turns are their own rows (rather
// than one accumulated text blob) so they can be appended one at a time as
// they arrive without a read-modify-write race, matching how call_outcomes
// and email_sends are one-row-per-event elsewhere in this schema.
export const voiceChatSessions = pgTable('voice_chat_sessions', {
  id: text('id').primaryKey(),
  startPage: text('start_page'),
  startedAt: timestamp('started_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  endedAt: timestamp('ended_at', { withTimezone: true, mode: 'date' }),
});

export const voiceChatTurns = pgTable('voice_chat_turns', {
  id: text('id').primaryKey(),
  sessionId: text('session_id').notNull(),
  role: text('role').notNull(), // 'user' | 'assistant'
  text: text('text').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
}, (table) => ({
  sessionIdx: index('voice_chat_turns_session_idx').on(table.sessionId, table.createdAt),
}));

// Standing sales permission. Off until the operator turns rehearsal or live on.
// This is not the project autoapproveTools list: deploy and shell never read it.
export const outboundPolicies = pgTable('outbound_policies', {
  projectId: text('project_id').primaryKey(),
  mode: text('mode').notNull().default('off'), // off | rehearsal_only | capped_live
  killSwitch: boolean('kill_switch').notNull().default(false),
  rehearsalEmail: text('rehearsal_email'),
  rehearsalPhone: text('rehearsal_phone'),
  personaName: text('persona_name'),
  personaCompany: text('persona_company'),
  personaIndustry: text('persona_industry'),
  personaCity: text('persona_city'),
  dailyEmailCap: integer('daily_email_cap').notNull().default(25),
  dailyCallCap: integer('daily_call_cap').notNull().default(10),
  sendWindowStartHour: integer('send_window_start_hour').notNull().default(8),
  sendWindowEndHour: integer('send_window_end_hour').notNull().default(19),
  timezone: text('timezone').notNull().default('America/Chicago'),
  postalAddress: text('postal_address'),
  unsubscribeEmail: text('unsubscribe_email'),
  liveEnabledAt: timestamp('live_enabled_at', { withTimezone: true, mode: 'date' }),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

export const outboundAudit = pgTable('outbound_audit', {
  id: text('id').primaryKey(),
  projectId: text('project_id').notNull(),
  toolName: text('tool_name').notNull(),
  destination: text('destination'),
  leadId: text('lead_id'),
  policyMode: text('policy_mode').notNull(),
  providerId: text('provider_id'),
  rehearsal: boolean('rehearsal').notNull().default(false),
  detail: text('detail'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

export const salesSuggestionDismissals = pgTable('sales_suggestion_dismissals', {
  fingerprint: text('fingerprint').primaryKey(),
  dismissedAt: timestamp('dismissed_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

// ─── Health Metrics (time-series) ─────────────────────────────────────────────

export const healthMetrics = pgTable('health_metrics', {
  id: serial('id').primaryKey(),
  component: text('component').notNull(),          // 'database' | 'llmProviders' | 'memorySystem' | 'toolRegistry' | 'webSocket' | 'taskBacklog'
  status: text('status').notNull(),                 // 'healthy' | 'degraded' | 'critical'
  responseTimeMs: integer('response_time_ms'),
  detail: text('detail'),
  errorMessage: text('error_message'),
  checkedAt: timestamp('checked_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

// ─── Daily LLM Usage ────────────────────────────────────────────────────────

// Durable counterpart to core/token-ledger.ts. The in-process ledger keeps
// the hot-path budget check synchronous; this table survives Lightsail
// container replacement so a redeploy cannot reset the day's spend to zero.
export const llmTokenUsageDaily = pgTable('llm_token_usage_daily', {
  day: text('day').notNull(), // UTC YYYY-MM-DD
  provider: text('provider').notNull(),
  promptTokens: integer('prompt_tokens').notNull().default(0),
  completionTokens: integer('completion_tokens').notNull().default(0),
  calls: integer('calls').notNull().default(0),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
}, (table) => ({
  pk: primaryKey({ columns: [table.day, table.provider] }),
}));

// Durable counterpart to core/request-ledger.ts. Separate from the token table
// because the two allowances are denominated differently and bind
// independently: OpenRouter's free tier rations requests per account per day,
// while token caps are per provider. Keyed by ACCOUNT (the env var holding the
// key) rather than provider, because that is the unit the request allowance is
// charged against — several provider specs share one key, and one provider may
// be retried across several keys.
export const llmRequestUsageDaily = pgTable('llm_request_usage_daily', {
  day: text('day').notNull(), // UTC YYYY-MM-DD
  account: text('account').notNull(),
  // Every upstream attempt, including failures — a 429 or timeout still spent
  // the allowance, which is precisely what a request budget has to see.
  requests: integer('requests').notNull().default(0),
  succeeded: integer('succeeded').notNull().default(0),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
}, (table) => ({
  pk: primaryKey({ columns: [table.day, table.account] }),
}));

// Durable counterpart to core/spend-ledger.ts. A third table because the three
// budgets meter genuinely different things — tokens, requests, and dollars —
// and none is derivable from the others: a free request costs no money, and a
// paid request consumes no free request allowance.
//
// Money is stored in MICRO-dollars. A day of repeated float additions on
// fractions of a cent drifts; integers do not.
export const llmSpendDaily = pgTable('llm_spend_daily', {
  day: text('day').notNull(), // UTC YYYY-MM-DD
  provider: text('provider').notNull(),
  spentMicros: integer('spent_micros').notNull().default(0),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
}, (table) => ({
  pk: primaryKey({ columns: [table.day, table.provider] }),
}));

// ─── Component Health (real-time per-component snapshot) ──────────────────────

export const componentHealth = pgTable('component_health', {
  component: text('component').primaryKey(),        // same keys as healthMetrics.component
  status: text('status').notNull().default('healthy'),
  detail: text('detail'),
  lastCheckTime: timestamp('last_check_time', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  consecutiveFailures: integer('consecutive_failures').notNull().default(0),
  metadata: jsonb('metadata').$type<Record<string, unknown>>(),
});

// ─── Scheduled Jobs ───────────────────────────────────────────────────────────

export const scheduledJobs = pgTable('scheduled_jobs', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  jobType: text('job_type').notNull(),              // 'task_delegation' | 'health_check' | 'report_generation' | 'maintenance'
  cronExpression: text('cron_expression'),           // standard 5-part cron, null = one-time
  scheduledAt: timestamp('scheduled_at', { withTimezone: true, mode: 'date' }),  // for one-time jobs
  enabled: boolean('enabled').notNull().default(true),
  targetAgentId: text('target_agent_id'),
  payload: jsonb('payload').$type<Record<string, unknown>>(),
  priority: integer('priority').notNull().default(5),
  status: text('status').notNull().default('active'), // active | paused | completed | failed
  retryCount: integer('retry_count').notNull().default(0),
  maxRetries: integer('max_retries').notNull().default(3),
  error: text('error'),
  nextRunAt: timestamp('next_run_at', { withTimezone: true, mode: 'date' }),
  lastRunAt: timestamp('last_run_at', { withTimezone: true, mode: 'date' }),
  // Missed-run ledger (Phase 5.6): how many occurrences were collapsed into
  // the single catch-up run after downtime, and the policy that produced it.
  missedRuns: integer('missed_runs').notNull().default(0),
  catchUpMode: text('catch_up_mode').notNull().default('collapsed'), // collapsed | none
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

// ─── Job Execution Log ────────────────────────────────────────────────────────

export const jobExecutionLog = pgTable('job_execution_log', {
  id: serial('id').primaryKey(),
  jobId: text('job_id').notNull(),
  executionId: text('execution_id').notNull(),
  startedAt: timestamp('started_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true, mode: 'date' }),
  durationMs: integer('duration_ms'),
  status: text('status').notNull().default('running'), // running | completed | failed | timeout
  output: text('output'),
  error: text('error'),
});

// ─── Artifacts (durable object-store records) ────────────────────────────────
//
// Added 2026-09-06 with the durable artifact store (Phase 1 of the
// autonomous-execution scheduler). Every row maps to one object in the GCS
// bucket named by APEX_ARTIFACT_BUCKET. The tasks.result link column carries
// the object name; the DB row is the audit/metadata half, the bucket object is
// the bytes half. Kind mirrors the plan's taxonomy:
// document | build | code | workspace | deployment | other.

export const artifacts = pgTable('artifacts', {
  id: text('id').primaryKey(),
  taskId: text('task_id'),          // producing task, when there is one
  projectId: text('project_id'),    // owning project, when there is one
  objectName: text('object_name').notNull(), // e.g. projects/<projectId>/<taskId>/<filename>
  fileName: text('file_name').notNull(),
  mimeType: text('mime_type'),
  sizeBytes: integer('size_bytes').notNull().default(0),
  sha256: text('sha256'),
  publicUrl: text('public_url'),    // set by publish_artifact (autonomy mode / operator)
  kind: text('kind').notNull().default('other'), // document | build | code | workspace | deployment | other
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
}, (t) => ({
  taskIdx: uniqueIndex('artifacts_task_object_unique').on(t.taskId, t.objectName),
  projectIdx: uniqueIndex('artifacts_project_object_unique').on(t.projectId, t.objectName),
}));

// ─── Deploy Hooks (registrable hosting-platform webhooks) ────────────────────
//
// APEX can push finished works (sites/apps) to third-party hosting platforms
// only through hooks the operator registered here. hookUrl supports either a
// literal https URL or an `env:VAR_NAME` reference resolved at call time so
// secret webhook URLs are never stored in plaintext in the DB (they live in
// Secret Manager / environment config instead). Values are never logged.

export const deployHooks = pgTable('deploy_hooks', {
  id: text('id').primaryKey(),
  projectId: text('project_id'),
  name: text('name').notNull(),
  hookUrl: text('hook_url').notNull(), // https URL or env:VAR_NAME reference
  platform: text('platform').notNull().default('custom'), // vercel | railway | render | cloudflare | custom
  active: boolean('active').notNull().default(true),
  lastStatus: jsonb('last_status').$type<Record<string, unknown>>(),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
}, (t) => ({
  projectIdx: uniqueIndex('deploy_hooks_project_name_unique').on(t.projectId, t.name),
}));

// ─── Workstreams (durable deliverable units) ─────────────────────────────────
//
// A workstream is a long-lived unit of autonomous production: one repo/one
// deliverable family per row. work_generation plans batches of tasks from
// open workstreams; each workstream may own a GitHub repo (repoUrl) and an
// artifact prefix (artifactPrefix = projects/<projectId>/workspace/<name>/).

export const workstreams = pgTable('workstreams', {
  id: text('id').primaryKey(),
  projectId: text('project_id').notNull(),
  name: text('name').notNull(),
  goalId: text('goal_id'),
  repoUrl: text('repo_url'),
  artifactPrefix: text('artifact_prefix'),
  scheduleHint: text('schedule_hint').notNull().default('*/15 * * * *'),
  status: text('status').notNull().default('active'), // active | paused | archived
  autonomyLevel: text('autonomy_level').notNull().default('supervisor'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
}, (t) => ({
  projectNameUniq: uniqueIndex('workstreams_project_name_unique').on(t.projectId, t.name),
}));

// ─── Task Outcomes (learning & analytics) ──────────────────────────────────────

export const taskOutcomes = pgTable('task_outcomes', {
  id: serial('id').primaryKey(),
  taskId: text('task_id').notNull(),
  agentId: text('agent_id').notNull(),
  role: text('role').notNull(),
  durationMs: integer('duration_ms').notNull(),
  success: boolean('success').notNull(),
  qualityScore: real('quality_score').notNull().default(1.0),
  toolExecutions: integer('tool_executions').notNull().default(0),
  llmCalls: integer('llm_calls').notNull().default(0),
  iterations: integer('iterations').notNull().default(1),
  requiredApprovals: integer('required_approvals').notNull().default(0),
  errorType: text('error_type'),
  complexity: real('complexity').notNull().default(0.5),
  satisfactionMetric: real('satisfaction_metric').notNull().default(1.0),
  tags: jsonb('tags').$type<string[]>(),
  recordedAt: timestamp('recorded_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

// ─── Learning Insights ────────────────────────────────────────────────────────

export const learningInsights = pgTable('learning_insights', {
  id: text('id').primaryKey(),
  insightType: text('insight_type').notNull(), // 'pattern' | 'improvement' | 'warning'
  title: text('title').notNull(),
  description: text('description').notNull(),
  confidence: real('confidence').notNull().default(0.8), // 0.0 – 1.0
  evidence: jsonb('evidence').$type<Record<string, unknown>>(),
  applied: boolean('applied').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }),
});

// ─── Strategy Recommendations ─────────────────────────────────────────────────

export const strategyRecommendations = pgTable('strategy_recommendations', {
  id: text('id').primaryKey(),
  recommendationType: text('recommendation_type').notNull(), // 'tool_optimization' | 'delegation_improvement' | 'error_mitigation'
  title: text('title').notNull(),
  text: text('text').notNull(),
  expectedImpact: text('expected_impact').notNull(),
  confidence: real('confidence').notNull().default(0.8),
  status: text('status').notNull().default('pending'), // pending | approved | rejected | applied | superseded
  reviewedAt: timestamp('reviewed_at', { withTimezone: true, mode: 'date' }),
  reviewerNote: text('reviewer_note'),
  fingerprint: text('fingerprint'),
  lifecycleKey: text('lifecycle_key'),
  affectedRole: text('affected_role'),
  failureCategory: text('failure_category'),
  proposedAction: text('proposed_action'),
  insightType: text('insight_type'),
  evidence: jsonb('evidence').$type<Record<string, unknown>>().notNull().default({}),
  occurrences: integer('occurrences').notNull().default(1),
  firstObservedAt: timestamp('first_observed_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  lastObservedAt: timestamp('last_observed_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  supersededById: text('superseded_by_id'),
  supersededAt: timestamp('superseded_at', { withTimezone: true, mode: 'date' }),
  supersedeReason: text('supersede_reason'),
  regressionOfId: text('regression_of_id'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

// ─── Autonomous Opportunities ───────────────────────────────────────────────
//
// Durable, novelty-aware improvement ideas for Apex itself and every project
// it operates. A unique semantic fingerprint turns repeated/paraphrased ideas
// into evidence (`occurrences`) instead of dashboard spam. Dismissed ideas stay
// as negative memory so the discovery agent cannot keep proposing them.

export const opportunities = pgTable('opportunities', {
  id: text('id').primaryKey(),
  projectId: text('project_id'),
  fingerprint: text('fingerprint').notNull(),
  source: text('source').notNull().default('opportunity_discovery'),
  category: text('category').notNull(),
  title: text('title').notNull(),
  description: text('description').notNull(),
  rationale: text('rationale').notNull(),
  evidence: jsonb('evidence').$type<Record<string, unknown>>().notNull().default({}),
  proposedPlan: jsonb('proposed_plan').$type<Record<string, unknown>>().notNull().default({}),
  impact: text('impact').notNull().default('medium'),
  difficulty: text('difficulty').notNull().default('medium'),
  confidence: real('confidence').notNull().default(0.65),
  novelty: real('novelty').notNull().default(0.7),
  valueScore: integer('value_score').notNull().default(50),
  status: text('status').notNull().default('proposed'), // proposed | accepted | scheduled | in_progress | implemented | dismissed | expired
  goalTitle: text('goal_title').notNull(),
  goalDescription: text('goal_description').notNull(),
  goalPriority: integer('goal_priority').notNull().default(5),
  goalId: text('goal_id'),
  generatedByAgentId: text('generated_by_agent_id'),
  generationId: text('generation_id'),
  occurrences: integer('occurrences').notNull().default(1),
  dismissalReason: text('dismissal_reason'),
  firstSeenAt: timestamp('first_seen_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  lastSeenAt: timestamp('last_seen_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
}, (table) => ({
  fingerprintUnique: uniqueIndex('opportunities_fingerprint_unique').on(table.fingerprint),
}));

// ─── Performance Baselines ───────────────────────────────────────────────────

export const performanceBaselines = pgTable('performance_baselines', {
  metricName: text('metric_name').primaryKey(), // e.g. 'avg_task_duration_ms', 'overall_success_rate'
  baselineValue: real('baseline_value').notNull(),
  measurementWindow: text('measurement_window').notNull().default('30d'),
  sampleSize: integer('sample_size').notNull().default(0),
  validUntil: timestamp('valid_until', { withTimezone: true, mode: 'date' }),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

// ─── Pipeline Runs ─────────────────────────────────────────────────────────────

export const pipelineRuns = pgTable('pipeline_runs', {
  id: text('id').primaryKey(),
  repo: text('repo').notNull().default('Apex'),
  branch: text('branch').notNull().default('main'),
  commitSha: text('commit_sha'),
  status: text('status').notNull().default('running'), // running | success | failed | cancelled
  triggerType: text('trigger_type').notNull().default('manual'), // manual | scheduled | webhook
  startedAt: timestamp('started_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true, mode: 'date' }),
  durationMs: integer('duration_ms'),
  error: text('error'),
});

// ─── Test Results ─────────────────────────────────────────────────────────────

export const testResults = pgTable('test_results', {
  id: serial('id').primaryKey(),
  runId: text('run_id').notNull(),
  totalTests: integer('total_tests').notNull().default(0),
  passed: integer('passed').notNull().default(0),
  failed: integer('failed').notNull().default(0),
  skipped: integer('skipped').notNull().default(0),
  durationMs: integer('duration_ms').notNull().default(0),
  coveragePct: real('coverage_pct'),
  testReport: jsonb('test_report').$type<Record<string, unknown>>(),
  recordedAt: timestamp('recorded_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

// ─── Lint Results ─────────────────────────────────────────────────────────────

export const lintResults = pgTable('lint_results', {
  id: serial('id').primaryKey(),
  runId: text('run_id').notNull(),
  totalFiles: integer('total_files').notNull().default(0),
  errors: integer('errors').notNull().default(0),
  warnings: integer('warnings').notNull().default(0),
  lintReport: jsonb('lint_report').$type<Record<string, unknown>>(),
  recordedAt: timestamp('recorded_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

// ─── Deployments ──────────────────────────────────────────────────────────────

export const deployments = pgTable('deployments', {
  id: text('id').primaryKey(),
  runId: text('run_id'),
  environment: text('environment').notNull().default('production'), // staging | production
  platform: text('platform').notNull().default('local'), // legacy migration-back values: cloud-run | local; current Railway production releases are tracked outside this field
  deploymentUrl: text('deployment_url'),
  status: text('status').notNull().default('pending'), // pending | deploying | healthy | degraded | failed | rolled_back
  rolledBack: boolean('rolled_back').notNull().default(false),
  error: text('error'),
  deployedAt: timestamp('deployed_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

// ─── Portfolio Applications ───────────────────────────────────────────────────

export const applications = pgTable('applications', {
  id: text('id').primaryKey(), // e.g. 'buildmybot2', 'aria', 'autonomous-coder'
  name: text('name').notNull(),
  repoUrl: text('repo_url').notNull(),
  status: text('status').notNull().default('active'), // active | degraded | inactive
  healthScore: real('health_score').notNull().default(1.0),
  lastSyncAt: timestamp('last_sync_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

// ─── Application Tasks ────────────────────────────────────────────────────────

export const applicationTasks = pgTable('application_tasks', {
  id: serial('id').primaryKey(),
  appId: text('app_id').notNull(),
  taskName: text('task_name').notNull(),
  status: text('status').notNull().default('pending'), // pending | in_progress | completed | failed
  error: text('error'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true, mode: 'date' }),
});

// ─── Predictive Forecasts ─────────────────────────────────────────────────────

export const predictiveForecasts = pgTable('predictive_forecasts', {
  id: text('id').primaryKey(),
  metricName: text('metric_name').notNull(),
  forecastValue: real('forecast_value').notNull(),
  confidence: real('confidence').notNull().default(0.8),
  window: text('window').notNull().default('7d'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

// ─── Risk Assessments ─────────────────────────────────────────────────────────

export const riskAssessments = pgTable('risk_assessments', {
  id: text('id').primaryKey(),
  target: text('target').notNull(),
  riskLevel: text('risk_level').notNull(), // low | medium | high | critical
  details: text('details').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

// ─── Relations ────────────────────────────────────────────────────────────────

// ─── Integration Settings (server-side persisted API keys) ────────────────────
//
// Backs the dashboard's Settings/Integrations panel. Previously this panel
// only wrote to browser localStorage with a comment admitting "in production
// these would go to env vars via API" — meaning Save never actually did
// anything. This table is that real persistence: values written here are
// loaded into process.env at boot AND applied live on save, so the LLM
// fallback chain (llm-client.ts, which reads process.env[provider.apiKeyEnv])
// picks them up with no further code changes. Values are write-only from the
// API's perspective — GET endpoints only ever return configured:boolean,
// never the plaintext value.
export const websocketTickets = pgTable('websocket_tickets', {
  ticket: text('ticket').primaryKey(),
  expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
});

export const integrationSettings = pgTable('integration_settings', {
  key: text('key').primaryKey(), // env var name, e.g. 'GROQ_API_KEY'
  value: text('value').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedBy: text('updated_by'),
});

export const agentRelations = relations(agents, ({ one, many }) => ({
  parent: one(agents, { fields: [agents.parentId], references: [agents.id] }),
  children: many(agents),
  tasks: many(tasks),
  memories: many(memories),
  logs: many(logs),
  sentMessages: many(messages, { relationName: 'sentMessages' }),
  receivedMessages: many(messages, { relationName: 'receivedMessages' }),
}));

export const projectRelations = relations(projects, ({ many }) => ({
  goals: many(goals),
  opportunities: many(opportunities),
}));

export const opportunityRelations = relations(opportunities, ({ one }) => ({
  project: one(projects, { fields: [opportunities.projectId], references: [projects.id] }),
  goal: one(goals, { fields: [opportunities.goalId], references: [goals.id] }),
}));

export const goalRelations = relations(goals, ({ many, one }) => ({
  tasks: many(tasks),
  assignedAgent: one(agents, { fields: [goals.assignedAgentId], references: [agents.id] }),
  project: one(projects, { fields: [goals.projectId], references: [projects.id] }),
}));

export const taskRelations = relations(tasks, ({ one, many }) => ({
  goal: one(goals, { fields: [tasks.goalId], references: [goals.id] }),
  parent: one(tasks, { fields: [tasks.parentTaskId], references: [tasks.id] }),
  children: many(tasks),
  assignedAgent: one(agents, { fields: [tasks.assignedAgentId], references: [agents.id] }),
  logs: many(logs),
  approvals: many(approvals),
}));

export const memoryRelations = relations(memories, ({ one }) => ({
  agent: one(agents, { fields: [memories.agentId], references: [agents.id] }),
}));

export const logRelations = relations(logs, ({ one }) => ({
  agent: one(agents, { fields: [logs.agentId], references: [agents.id] }),
  task: one(tasks, { fields: [logs.taskId], references: [tasks.id] }),
}));

export const approvalRelations = relations(approvals, ({ one }) => ({
  task: one(tasks, { fields: [approvals.taskId], references: [tasks.id] }),
  agent: one(agents, { fields: [approvals.agentId], references: [agents.id] }),
}));

export const messageRelations = relations(messages, ({ one }) => ({
  from: one(agents, { fields: [messages.fromAgentId], references: [agents.id], relationName: 'sentMessages' }),
  to: one(agents, { fields: [messages.toAgentId], references: [agents.id], relationName: 'receivedMessages' }),
}));

export const researchedLeadRelations = relations(researchedLeads, ({ one }) => ({
  researchedByAgent: one(agents, { fields: [researchedLeads.researchedByAgentId], references: [agents.id] }),
}));

export const jobExecutionLogRelations = relations(jobExecutionLog, ({ one }) => ({
  job: one(scheduledJobs, { fields: [jobExecutionLog.jobId], references: [scheduledJobs.id] }),
}));

export const scheduledJobRelations = relations(scheduledJobs, ({ many }) => ({
  executions: many(jobExecutionLog),
}));

// ─── Type Exports ─────────────────────────────────────────────────────────────

export type Agent = typeof agents.$inferSelect;
export type NewAgent = typeof agents.$inferInsert;
export type Goal = typeof goals.$inferSelect;
export type NewGoal = typeof goals.$inferInsert;
export type Task = typeof tasks.$inferSelect;
export type NewTask = typeof tasks.$inferInsert;
export type Memory = typeof memories.$inferSelect;
export type NewMemory = typeof memories.$inferInsert;
export type Log = typeof logs.$inferSelect;
export type Approval = typeof approvals.$inferSelect;
export type Message = typeof messages.$inferSelect;
export type ResearchedLead = typeof researchedLeads.$inferSelect;
export type NewResearchedLead = typeof researchedLeads.$inferInsert;
export type HealthMetric = typeof healthMetrics.$inferSelect;
export type ComponentHealthRow = typeof componentHealth.$inferSelect;
export type ScheduledJob = typeof scheduledJobs.$inferSelect;
export type NewScheduledJob = typeof scheduledJobs.$inferInsert;
export type JobExecutionLogEntry = typeof jobExecutionLog.$inferSelect;
export type TaskOutcome = typeof taskOutcomes.$inferSelect;
export type NewTaskOutcome = typeof taskOutcomes.$inferInsert;
export type LearningInsight = typeof learningInsights.$inferSelect;
export type NewLearningInsight = typeof learningInsights.$inferInsert;
export type StrategyRecommendation = typeof strategyRecommendations.$inferSelect;
export type NewStrategyRecommendation = typeof strategyRecommendations.$inferInsert;
export type Opportunity = typeof opportunities.$inferSelect;
export type NewOpportunity = typeof opportunities.$inferInsert;
export type PerformanceBaseline = typeof performanceBaselines.$inferSelect;
export type NewPerformanceBaseline = typeof performanceBaselines.$inferInsert;
export type PipelineRun = typeof pipelineRuns.$inferSelect;
export type NewPipelineRun = typeof pipelineRuns.$inferInsert;
export type TestResultRow = typeof testResults.$inferSelect;
export type NewTestResultRow = typeof testResults.$inferInsert;
export type LintResultRow = typeof lintResults.$inferSelect;
export type NewLintResultRow = typeof lintResults.$inferInsert;
export type DeploymentRow = typeof deployments.$inferSelect;
export type NewDeploymentRow = typeof deployments.$inferInsert;
export type ApplicationRow = typeof applications.$inferSelect;
export type NewApplicationRow = typeof applications.$inferInsert;
export type ApplicationTaskRow = typeof applicationTasks.$inferSelect;
export type NewApplicationTaskRow = typeof applicationTasks.$inferInsert;
export type PredictiveForecastRow = typeof predictiveForecasts.$inferSelect;
export type NewPredictiveForecastRow = typeof predictiveForecasts.$inferInsert;
export type RiskAssessmentRow = typeof riskAssessments.$inferSelect;
export type NewRiskAssessmentRow = typeof riskAssessments.$inferInsert;
export type Artifact = typeof artifacts.$inferSelect;
export type NewArtifact = typeof artifacts.$inferInsert;
export type DeployHook = typeof deployHooks.$inferSelect;
export type NewDeployHook = typeof deployHooks.$inferInsert;
export type Workstream = typeof workstreams.$inferSelect;
export type NewWorkstream = typeof workstreams.$inferInsert;
export type TaskCheckpointRow = typeof taskCheckpoints.$inferSelect;
export type NewTaskCheckpointRow = typeof taskCheckpoints.$inferInsert;
export type WorkerHeartbeatRow = typeof workerHeartbeats.$inferSelect;
export type NewWorkerHeartbeatRow = typeof workerHeartbeats.$inferInsert;

// ─── Send safeguard ───────────────────────────────────────────────────────────
// Additive outbound gate. Events are append-only. The operator code stores a
// scrypt hash and salt only — never the code itself.

export const sendJobs = pgTable('send_jobs', {
  id: text('id').primaryKey(),
  campaignKey: text('campaign_key'),
  storyKey: text('story_key'),
  fullAuto: boolean('full_auto').notNull().default(false),
  status: text('status').notNull().default('waiting_confirm'),
  confirm1At: timestamp('confirm1_at', { withTimezone: true, mode: 'date' }),
  confirm2At: timestamp('confirm2_at', { withTimezone: true, mode: 'date' }),
  codeVerifiedAt: timestamp('code_verified_at', { withTimezone: true, mode: 'date' }),
  contentHash: text('content_hash').notNull(),
  createdBy: text('created_by').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
}, (table) => ({
  campaignCreatedIdx: index('send_jobs_campaign_created_idx').on(table.campaignKey, table.createdAt),
  storyCreatedIdx: index('send_jobs_story_created_idx').on(table.storyKey, table.createdAt),
  statusIdx: index('send_jobs_status_idx').on(table.status),
}));

export const sendJobRecipients = pgTable('send_job_recipients', {
  id: text('id').primaryKey(),
  jobId: text('job_id').notNull(),
  channel: text('channel').notNull(),
  destination: text('destination').notNull(),
  messageText: text('message_text').notNull(),
  payload: jsonb('payload').$type<Record<string, unknown>>().notNull().default({}),
  status: text('status').notNull().default('queued'),
  released: boolean('released').notNull().default(false),
  externalId: text('external_id'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
}, (table) => ({
  jobIdx: index('send_job_recipients_job_idx').on(table.jobId),
}));

export const sendSafeguardEvents = pgTable('send_safeguard_events', {
  id: text('id').primaryKey(),
  jobId: text('job_id'),
  eventType: text('event_type').notNull(),
  detail: jsonb('detail').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
}, (table) => ({
  jobCreatedIdx: index('send_safeguard_events_job_created_idx').on(table.jobId, table.createdAt),
}));

export const operatorSendCode = pgTable('operator_send_code', {
  id: text('id').primaryKey().default('operator'),
  codeHash: text('code_hash'),
  salt: text('salt'),
  failedAttempts: integer('failed_attempts').notNull().default(0),
  locked: boolean('locked').notNull().default(false),
  lockedAt: timestamp('locked_at', { withTimezone: true, mode: 'date' }),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

export const operatorDashboardSessions = pgTable('operator_dashboard_sessions', {
  tokenHash: text('token_hash').primaryKey(),
  origin: text('origin').notNull(),
  expiresAt: timestamp('expires_at', { withTimezone: true, mode: 'date' }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

// ─── Newsroom ────────────────────────────────────────────────────────────────
// Mass news dissemination. A story holds the copy once; each dissemination row
// records what was staged for one channel and which send-safeguard job carries
// it. Nothing in this section sends on its own — every email/SMS/call row points
// at a job that still has to clear Pending sends.

export const newsroomStories = pgTable('newsroom_stories', {
  id: text('id').primaryKey(),
  headline: text('headline').notNull(),
  summary: text('summary').notNull().default(''),
  body: text('body').notNull().default(''),
  category: text('category').notNull().default('general'),
  /** standard | developing | urgent — how the desk frames it, not a send priority. */
  urgency: text('urgency').notNull().default('standard'),
  /** draft | published | archived */
  status: text('status').notNull().default('draft'),
  /** manual | feed — how the article entered the Newsroom (Phase 3). */
  sourceKind: text('source_kind').notNull().default('manual'),
  sourceUrl: text('source_url'),
  /** Feed guid/id/link, the import dedupe key. Null for manual stories. */
  externalId: text('external_id'),
  topicTags: text('topic_tags').array().notNull().default(sql`ARRAY[]::text[]`),
  createdBy: text('created_by').notNull().default('operator'),
  publishedAt: timestamp('published_at', { withTimezone: true, mode: 'date' }),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
}, (table) => ({
  statusCreatedIdx: index('newsroom_stories_status_created_idx').on(table.status, table.createdAt),
}));

export const newsroomDisseminations = pgTable('newsroom_disseminations', {
  id: text('id').primaryKey(),
  storyId: text('story_id').notNull(),
  /** email | sms | phone | social */
  channel: text('channel').notNull(),
  /** staged | awaiting_clearance | ready | blocked | failed */
  status: text('status').notNull().default('staged'),
  audience: text('audience').notNull().default('all contacts'),
  recipientCount: integer('recipient_count').notNull().default(0),
  subject: text('subject'),
  messageText: text('message_text').notNull().default(''),
  /** x | facebook | instagram | linkedin — social rows only. */
  platform: text('platform'),
  sendJobId: text('send_job_id'),
  detail: jsonb('detail').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
}, (table) => ({
  storyIdx: index('newsroom_disseminations_story_idx').on(table.storyId, table.createdAt),
}));

export type NewsroomStoryRow = typeof newsroomStories.$inferSelect;
export type NewsroomDisseminationRow = typeof newsroomDisseminations.$inferSelect;

// Newsroom hub (overhaul Phase 3): saved audience segments, drip plans,
// per-contact enrollments, and the per-contact message audit record. Every
// generated message is stored exactly as staged; staging still only creates
// Pending Sends jobs, so nothing here can send on its own.

export const newsroomSegments = pgTable('newsroom_segments', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  /** SegmentCriteria JSON (tags, stages, companies, territories, topics…). */
  criteria: jsonb('criteria').$type<Record<string, unknown>>().notNull().default({}),
  status: text('status').notNull().default('active'), // active | archived
  createdBy: text('created_by').notNull().default('operator'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

export const newsroomSequences = pgTable('newsroom_sequences', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  /** DripStep[] JSON: [{ channel, delayDays }] text → email → call by default. */
  steps: jsonb('steps').$type<Array<{ channel: string; delayDays: number }>>().notNull().default([]),
  /** MessageTemplates JSON. */
  templates: jsonb('templates').$type<Record<string, unknown>>().notNull().default({}),
  status: text('status').notNull().default('active'), // active | archived
  createdBy: text('created_by').notNull().default('operator'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

export const newsroomDripEnrollments = pgTable('newsroom_drip_enrollments', {
  id: text('id').primaryKey(),
  storyId: text('story_id').notNull(),
  segmentId: text('segment_id'),
  sequenceId: text('sequence_id'),
  contactId: text('contact_id').notNull(),
  /** active | waiting | completed | stopped_reply | stopped_opt_out | stopped_operator | stopped_suppressed */
  status: text('status').notNull().default('waiting'),
  stepIndex: integer('step_index').notNull().default(0),
  steps: jsonb('steps').$type<Array<{ channel: string; delayDays: number }>>().notNull().default([]),
  templates: jsonb('templates').$type<Record<string, unknown>>().notNull().default({}),
  nextAt: timestamp('next_at', { withTimezone: true, mode: 'date' }),
  stopReason: text('stop_reason'),
  enrolledAt: timestamp('enrolled_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
}, (table) => ({
  storyContactIdx: index('newsroom_drip_enrollments_story_contact_idx').on(table.storyId, table.contactId),
  dueIdx: index('newsroom_drip_enrollments_due_idx').on(table.status, table.nextAt),
}));

export const newsroomMessages = pgTable('newsroom_messages', {
  id: text('id').primaryKey(),
  storyId: text('story_id').notNull(),
  enrollmentId: text('enrollment_id'),
  contactId: text('contact_id').notNull(),
  stepIndex: integer('step_index').notNull().default(0),
  channel: text('channel').notNull(), // email | sms | phone
  destination: text('destination').notNull(),
  subject: text('subject'),
  body: text('body').notNull(),
  priorDiscussionRef: text('prior_discussion_ref'),
  generator: text('generator').notNull().default('deterministic'), // deterministic | llm
  /** planned | awaiting_clearance | blocked | failed | skipped_stopped */
  status: text('status').notNull().default('planned'),
  sendJobId: text('send_job_id'),
  scheduledAt: timestamp('scheduled_at', { withTimezone: true, mode: 'date' }),
  detail: jsonb('detail').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
}, (table) => ({
  storyIdx: index('newsroom_messages_story_idx').on(table.storyId, table.createdAt),
  contactIdx: index('newsroom_messages_contact_idx').on(table.contactId, table.createdAt),
}));

export type NewsroomSegmentRow = typeof newsroomSegments.$inferSelect;
export type NewsroomSequenceRow = typeof newsroomSequences.$inferSelect;
export type NewsroomDripEnrollmentRow = typeof newsroomDripEnrollments.$inferSelect;
export type NewsroomMessageRow = typeof newsroomMessages.$inferSelect;

export type SendJobRow = typeof sendJobs.$inferSelect;
export type SendJobRecipientRow = typeof sendJobRecipients.$inferSelect;
export type SendSafeguardEventRow = typeof sendSafeguardEvents.$inferSelect;
export type OperatorSendCodeRow = typeof operatorSendCode.$inferSelect;
export type OperatorDashboardSessionRow = typeof operatorDashboardSessions.$inferSelect;

// Webinar platform (overhaul Phase 4): catalog entries are data — topic,
// host avatar, slides, knowledge docs, qualifying questions, offer/CTA —
// so a second webinar needs no code change. Sessions reference a catalog
// entry; legacy sessions with no webinar_id keep the default segments.
export const webinars = pgTable('webinars', {
  id: text('id').primaryKey(),
  slug: text('slug').notNull().unique(),
  title: text('title').notNull(),
  topic: text('topic').notNull().default(''),
  description: text('description').notNull().default(''),
  hostName: text('host_name').notNull().default('Don'),
  hostAvatar: text('host_avatar').notNull().default(''),
  avatarProvider: text('avatar_provider').notNull().default('anam'),
  mode: text('mode').notNull().default('autonomous'), // autonomous | cohost
  ctaLabel: text('cta_label').notNull().default('Learn more'),
  ctaUrl: text('cta_url').notNull().default(''),
  slides: jsonb('slides').$type<Array<Record<string, unknown>>>().notNull().default([]),
  knowledgeDocs: jsonb('knowledge_docs').$type<Array<Record<string, unknown>>>().notNull().default([]),
  qualifyingQuestions: jsonb('qualifying_questions').$type<Array<Record<string, unknown>>>().notNull().default([]),
  status: text('status').notNull().default('active'), // draft | active | archived
  workspaceId: text('workspace_id').notNull().default('apex-commercial'),
  visibility: text('visibility').notNull().default('commercial'), // commercial | owner_private
  track: jsonb('track').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

export const webinarQualifyingAnswers = pgTable('webinar_qualifying_answers', {
  id: text('id').primaryKey(),
  sessionId: text('session_id').notNull(),
  attendeeId: text('attendee_id').notNull(),
  questionId: text('question_id').notNull(),
  answer: text('answer').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
}, (table) => ({
  sessionAttendeeIdx: index('webinar_qualifying_answers_session_idx').on(table.sessionId, table.attendeeId),
}));

export type WebinarRow = typeof webinars.$inferSelect;
export type WebinarQualifyingAnswerRow = typeof webinarQualifyingAnswers.$inferSelect;

// Manual Phases 2-5 (additive): guided progress (one record per
// session+attendee), follow-up requests (persisted only on submit),
// managed deployments, trigger dedupe ledger, packaging measurements.
export const webinarProgress = pgTable('webinar_progress', {
  id: text('id').primaryKey(),
  sessionId: text('session_id').notNull(),
  attendeeId: text('attendee_id').notNull(),
  trackSlug: text('track_slug').notNull(),
  channel: text('channel').notNull().default('avatar'), // avatar | voice | chat | text
  currentStepIndex: integer('current_step_index').notNull().default(0),
  answers: jsonb('answers').$type<Record<string, string>>().notNull().default({}),
  confirmedAssumptions: jsonb('confirmed_assumptions').$type<string[]>().notNull().default([]),
  status: text('status').notNull().default('in_progress'),
  startedAt: timestamp('started_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true, mode: 'date' }),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

export const webinarFollowupRequests = pgTable('webinar_followup_requests', {
  id: text('id').primaryKey(),
  sessionId: text('session_id').notNull(),
  attendeeId: text('attendee_id').notNull(),
  trackSlug: text('track_slug').notNull(),
  kind: text('kind').notNull(),
  route: text('route'),
  detail: jsonb('detail').$type<Record<string, string>>().notNull().default({}),
  submittedAt: timestamp('submitted_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

export const managedDeployments = pgTable('managed_deployments', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  objective: text('objective').notNull().default(''),
  owner: text('owner').notNull().default(''),
  target: text('target').notNull().default(''),
  approvedChannels: jsonb('approved_channels').$type<string[]>().notNull().default([]),
  handoffCriteria: text('handoff_criteria').notNull().default(''),
  dailyCostLimitMicros: integer('daily_cost_limit_micros').notNull().default(0),
  monthlyCostLimitMicros: integer('monthly_cost_limit_micros').notNull().default(0),
  status: text('status').notNull().default('draft'),
  ownerApprovalRequiredFor: jsonb('owner_approval_required_for').$type<string[]>().notNull().default([]),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

export const deploymentTriggerEvents = pgTable('deployment_trigger_events', {
  id: text('id').primaryKey(),
  eventId: text('event_id').notNull().unique(),
  deploymentId: text('deployment_id').notNull(),
  channel: text('channel').notNull(),
  kind: text('kind').notNull(),
  contactId: text('contact_id'),
  decision: text('decision').notNull(),
  reason: text('reason').notNull().default(''),
  occurredAt: timestamp('occurred_at', { withTimezone: true, mode: 'date' }),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

export const packagingMeasurements = pgTable('packaging_measurements', {
  id: text('id').primaryKey(),
  trackSlug: text('track_slug').notNull(),
  deploymentId: text('deployment_id'),
  sessionsStarted: integer('sessions_started').notNull().default(0),
  sessionsCompleted: integer('sessions_completed').notNull().default(0),
  qualifiedBookings: integer('qualified_bookings').notNull().default(0),
  avatarCostMicros: integer('avatar_cost_micros').notNull().default(0),
  modelCostMicros: integer('model_cost_micros').notNull().default(0),
  setupMinutes: integer('setup_minutes').notNull().default(0),
  supportMinutes: integer('support_minutes').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

export type WebinarProgressRow = typeof webinarProgress.$inferSelect;
export type ManagedDeploymentRow = typeof managedDeployments.$inferSelect;
export type PackagingMeasurementRow = typeof packagingMeasurements.$inferSelect;

// Pilot application intake (Manual Phase 1, additive).
export const pilotApplications = pgTable('pilot_applications', {
  id: text('id').primaryKey(),
  sell: text('sell').notNull(),
  reach: text('reach').notNull(),
  qualified: text('qualified').notNull(),
  email: text('email').notNull(),
  status: text('status').notNull().default('new'),
  dedupeKey: text('dedupe_key').notNull().unique(),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});
export type PilotApplicationRow = typeof pilotApplications.$inferSelect;

// Workforce accountability (overhaul Phase 5): every agent run records its
// objective, cost route, and the artifact/metric it produced. A finished
// task with no output row is flagged zero-output, not celebrated.
export const agentRunOutputs = pgTable('agent_run_outputs', {
  id: text('id').primaryKey(),
  // Deterministic per-run identity (task + attempt). Unique when present so
  // the agent runtime can auto-write one row per finished run and a retry
  // of that write can never double-count output.
  runKey: text('run_key'),
  taskId: text('task_id'),
  agentId: text('agent_id').notNull(),
  module: text('module'),
  objective: text('objective'),
  artifactType: text('artifact_type'),
  artifactRef: text('artifact_ref'),
  metricName: text('metric_name'),
  metricValue: real('metric_value'),
  costRoute: text('cost_route').notNull().default('none'), // free | byok | paid | none
  provider: text('provider'),
  model: text('model'),
  tokensIn: integer('tokens_in'),
  tokensOut: integer('tokens_out'),
  costMicros: integer('cost_micros').notNull().default(0),
  outcome: text('outcome'),
  detail: jsonb('detail').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
}, (table) => ({
  agentIdx: index('agent_run_outputs_agent_idx').on(table.agentId, table.createdAt),
  taskIdx: index('agent_run_outputs_task_idx').on(table.taskId),
  runKeyUniq: uniqueIndex('agent_run_outputs_run_key_unique').on(table.runKey).where(sql`run_key IS NOT NULL`),
}));

// Delegation ledger: parent/child task, who delegated to whom, the
// acceptance check, and the artifact evidence that closed it.
export const agentDelegations = pgTable('agent_delegations', {
  id: text('id').primaryKey(),
  parentTaskId: text('parent_task_id'),
  childTaskId: text('child_task_id'),
  fromAgentId: text('from_agent_id').notNull(),
  toAgentId: text('to_agent_id').notNull(),
  objective: text('objective'),
  acceptanceCheck: text('acceptance_check').notNull(),
  status: text('status').notNull().default('open'), // open | completed | cancelled
  evidenceRef: text('evidence_ref'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true, mode: 'date' }),
});

// Practice pitch runs: simulation plan + scorecard. Destination is always
// the operator saved rehearsal phone; the lead is never contacted.
export const practicePitchRuns = pgTable('practice_pitch_runs', {
  id: text('id').primaryKey(),
  leadId: text('lead_id'),
  companyName: text('company_name'),
  status: text('status').notNull().default('planned'), // planned | called | scored
  plan: jsonb('plan').$type<Record<string, unknown>>().notNull().default({}),
  scorecard: jsonb('scorecard').$type<Record<string, unknown>>(),
  callRef: text('call_ref'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

export type AgentRunOutputRow = typeof agentRunOutputs.$inferSelect;
export type AgentDelegationRow = typeof agentDelegations.$inferSelect;
export type PracticePitchRunRow = typeof practicePitchRuns.$inferSelect;

// Reporting + integrations (overhaul Phase 6): generic webhook delivery
// audit/retry ledger and explainable automation run log. Inbound provider
// events keep using provider_events (unique provider+event id); these tables
// record outbound deliveries and automation evaluations.
export const webhookDeliveries = pgTable('webhook_deliveries', {
  id: text('id').primaryKey(),
  // Caller-supplied idempotency key for outbound deliveries: enqueueing the
  // same event twice returns the existing audit row instead of sending twice.
  deliveryKey: text('delivery_key'),
  direction: text('direction').notNull().default('outbound'), // outbound | inbound
  provider: text('provider').notNull().default('generic'),
  eventType: text('event_type').notNull(),
  targetUrl: text('target_url'),
  status: text('status').notNull().default('queued'), // queued | delivered | retry_scheduled | failed | dry_run | received | rejected_signature
  attempt: integer('attempt').notNull().default(0),
  nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true, mode: 'date' }),
  signatureValid: boolean('signature_valid'),
  responseStatus: integer('response_status'),
  payload: jsonb('payload').$type<Record<string, unknown>>().notNull().default({}),
  lastError: text('last_error'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
}, (table) => ({
  statusIdx: index('webhook_deliveries_status_idx').on(table.status, table.nextAttemptAt),
  deliveryKeyUniq: uniqueIndex('webhook_deliveries_delivery_key_unique').on(table.deliveryKey).where(sql`delivery_key IS NOT NULL`),
}));

export const automationRuns = pgTable('automation_runs', {
  id: text('id').primaryKey(),
  automationId: text('automation_id').notNull(),
  automationName: text('automation_name'),
  trigger: text('trigger'),
  mode: text('mode').notNull().default('dry_run'), // dry_run | live
  matched: integer('matched').notNull().default(0),
  total: integer('total').notNull().default(0),
  outcome: text('outcome'),
  detail: jsonb('detail').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
}, (table) => ({
  automationIdx: index('automation_runs_automation_idx').on(table.automationId, table.createdAt),
}));

export type WebhookDeliveryRow = typeof webhookDeliveries.$inferSelect;
export type AutomationRunRow = typeof automationRuns.$inferSelect;

// ─── Outbound AI call campaigns (web-design sales) ───────────────────────────
// Separate from lead_campaigns. Optional contact_id links a lead to CRM later.

export const outboundCallCampaigns = pgTable('outbound_call_campaigns', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  status: text('status').notNull().default('draft'),
  killSwitch: boolean('kill_switch').notNull().default(false),
  config: jsonb('config').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

export const outboundCallLeads = pgTable('outbound_call_leads', {
  id: text('id').primaryKey(),
  campaignId: text('campaign_id').notNull(),
  contactId: text('contact_id'),
  businessName: text('business_name').notNull(),
  industry: text('industry'),
  whatTheyDo: text('what_they_do'),
  city: text('city'),
  state: text('state'),
  websiteUrl: text('website_url'),
  websiteProblem: text('website_problem'),
  problemVerifiedOn: text('problem_verified_on'),
  mainPhone: text('main_phone'),
  phoneE164: text('phone_e164'),
  phoneLineType: text('phone_line_type'),
  businessEmail: text('business_email'),
  decisionMakerName: text('decision_maker_name'),
  decisionMakerTitle: text('decision_maker_title'),
  decisionMakerDirectContact: text('decision_maker_direct_contact'),
  yearsInBusiness: text('years_in_business'),
  googleRating: text('google_rating'),
  googleReviews: text('google_reviews'),
  callOpener: text('call_opener'),
  sources: text('sources'),
  notes: text('notes'),
  websiteContactName: text('website_contact_name'),
  websiteContactRole: text('website_contact_role'),
  capturedEmail: text('captured_email'),
  emailDeclined: boolean('email_declined').notNull().default(false),
  emailUnsubscribed: boolean('email_unsubscribed').notNull().default(false),
  followUpEmailSentAt: timestamp('follow_up_email_sent_at', { withTimezone: true, mode: 'date' }),
  introEmailSentAt: timestamp('intro_email_sent_at', { withTimezone: true, mode: 'date' }),
  introEmailStatus: text('intro_email_status'),
  introResendId: text('intro_resend_id'),
  callAfter: timestamp('call_after', { withTimezone: true, mode: 'date' }),
  consentRecorded: boolean('consent_recorded').notNull().default(false),
  callStatus: text('call_status').notNull().default('pending'),
  attempts: integer('attempts').notNull().default(0),
  outcome: text('outcome'),
  followUpAt: timestamp('follow_up_at', { withTimezone: true, mode: 'date' }),
  skipReason: text('skip_reason'),
  lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true, mode: 'date' }),
  lastAttemptLocalDay: text('last_attempt_local_day'),
  lastAttemptLocalHour: integer('last_attempt_local_hour'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
}, (table) => ({
  campaignPhone: uniqueIndex('outbound_call_leads_campaign_phone_uidx').on(table.campaignId, table.phoneE164),
  campaignStatus: index('outbound_call_leads_campaign_status_idx').on(table.campaignId, table.callStatus),
}));

export const outboundCallSessions = pgTable('outbound_call_sessions', {
  id: text('id').primaryKey(),
  campaignId: text('campaign_id').notNull(),
  leadId: text('lead_id'),
  agentId: text('agent_id').notNull().default('RT01'),
  spokenName: text('spoken_name').notNull().default('Daniel'),
  testCall: boolean('test_call').notNull().default(false),
  status: text('status').notNull().default('dialing'),
  stage: text('stage').notNull().default('opening'),
  sentiment: text('sentiment').notNull().default('unknown'),
  toNumber: text('to_number').notNull(),
  fromNumber: text('from_number'),
  conferenceName: text('conference_name'),
  customerCallControlId: text('customer_call_control_id'),
  operatorCallControlId: text('operator_call_control_id'),
  operatorJoinRole: text('operator_join_role'),
  transcript: text('transcript').notNull().default(''),
  summary: text('summary'),
  recordingUrl: text('recording_url'),
  outcome: text('outcome'),
  hangupCause: text('hangup_cause'),
  ringMs: integer('ring_ms'),
  durationMs: integer('duration_ms'),
  websiteContactName: text('website_contact_name'),
  websiteContactRole: text('website_contact_role'),
  callbackAt: text('callback_at'),
  crmContactId: text('crm_contact_id'),
  crmLoggedAt: timestamp('crm_logged_at', { withTimezone: true, mode: 'date' }),
  capturedEmail: text('captured_email'),
  followUpEmailStatus: text('follow_up_email_status'),
  followUpResendId: text('follow_up_resend_id'),
  amdResult: text('amd_result'),
  amdDecision: text('amd_decision'),
  voicemailLeft: boolean('voicemail_left').notNull().default(false),
  answeredAt: timestamp('answered_at', { withTimezone: true, mode: 'date' }),
  helloAt: timestamp('hello_at', { withTimezone: true, mode: 'date' }),
  firstWordAt: timestamp('first_word_at', { withTimezone: true, mode: 'date' }),
  helloToFirstWordMs: integer('hello_to_first_word_ms'),
  endedAt: timestamp('ended_at', { withTimezone: true, mode: 'date' }),
  lastError: text('last_error'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

export const outboundCallEvents = pgTable('outbound_call_events', {
  id: text('id').primaryKey(),
  campaignId: text('campaign_id').notNull(),
  leadId: text('lead_id'),
  callId: text('call_id'),
  kind: text('kind').notNull(),
  message: text('message').notNull(),
  detail: jsonb('detail').$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

export const outboundCallQa = pgTable('outbound_call_qa', {
  id: text('id').primaryKey(),
  sessionId: text('session_id').notNull(),
  campaignId: text('campaign_id').notNull(),
  score: integer('score').notNull(),
  problems: jsonb('problems').$type<Array<{ type: string; quote: string; fix: string }>>().notNull().default([]),
  lessons: jsonb('lessons').$type<string[]>().notNull().default([]),
  timings: jsonb('timings').$type<Record<string, unknown>>().notNull().default({}),
  model: text('model'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
}, (table) => ({
  sessionUniq: uniqueIndex('outbound_call_qa_session_uidx').on(table.sessionId),
  campaignCreated: index('outbound_call_qa_campaign_created_idx').on(table.campaignId, table.createdAt.desc()),
}));

export const outboundCallQaLessons = pgTable('outbound_call_qa_lessons', {
  campaignId: text('campaign_id').primaryKey(),
  lessons: jsonb('lessons').$type<Array<{ lesson: string; count: number; createdAt: string; updatedAt: string }>>().notNull().default([]),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
});

export const outboundCallDnc = pgTable('outbound_call_dnc', {
  id: text('id').primaryKey(),
  phoneE164: text('phone_e164').notNull(),
  reason: text('reason'),
  source: text('source').notNull(),
  campaignId: text('campaign_id'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
}, (table) => ({
  phoneUniq: uniqueIndex('outbound_call_dnc_phone_uidx').on(table.phoneE164),
}));

export const outboundCallCrmLogs = pgTable('outbound_call_crm_logs', {
  id: text('id').primaryKey(),
  sessionId: text('session_id').notNull(),
  campaignId: text('campaign_id').notNull(),
  leadId: text('lead_id'),
  contactId: text('contact_id'),
  rep: text('rep').notNull(),
  spokenName: text('spoken_name').notNull(),
  testCall: boolean('test_call').notNull().default(false),
  toNumber: text('to_number').notNull(),
  outcome: text('outcome').notNull().default('dialing'),
  durationMs: integer('duration_ms').notNull().default(0),
  ringMs: integer('ring_ms').notNull().default(0),
  transcript: text('transcript').notNull().default(''),
  recordingUrl: text('recording_url'),
  websiteContactName: text('website_contact_name'),
  websiteContactRole: text('website_contact_role'),
  callbackAt: text('callback_at'),
  summary: text('summary'),
  finalized: boolean('finalized').notNull().default(false),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
}, (table) => ({
  sessionUniq: uniqueIndex('outbound_call_crm_logs_session_uidx').on(table.sessionId),
}));

export const outboundCallFollowupEmails = pgTable('outbound_call_followup_emails', {
  id: text('id').primaryKey(),
  campaignId: text('campaign_id').notNull(),
  leadId: text('lead_id').notNull(),
  sessionId: text('session_id').notNull(),
  toEmail: text('to_email').notNull(),
  status: text('status').notNull(),
  resendId: text('resend_id'),
  error: text('error'),
  createdAt: timestamp('created_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true, mode: 'date' }).notNull().defaultNow(),
}, (table) => ({
  leadUniq: uniqueIndex('outbound_call_followup_emails_lead_uidx').on(table.campaignId, table.leadId),
}));
