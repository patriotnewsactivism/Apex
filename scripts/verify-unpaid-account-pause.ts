/**
 * Guard: one unpaid or dead provider must not turn a short wait into a
 * permanent failure.
 *
 * On 2026-12-24 every agent run died on its first attempt. Groq had asked for a
 * five-second wait, but QwenCloud refused the call because its account was
 * overdue, and it reports that as HTTP 400. APEX read the 400 as a broken
 * request, so it threw a terminal chain failure instead of parking the task
 * until the wait was over. 47 of 47 failed tasks carried that refusal.
 *
 * This drives the real MultiProviderClient with fetch stubbed:
 *   1. an unpaid account plus a short rate limit parks the task;
 *   2. the unpaid account is then left alone, not called on every request;
 *   3. an unpaid account with nothing to wait for still fails for a person to fix;
 *   4. a withdrawn model plus a short rate limit parks the task;
 *   5. a genuinely malformed request still fails.
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = process.env.GITHUB_WORKSPACE ?? path.resolve(here, '..');

let failures = 0;
function check(label: string, ok: boolean, detail?: unknown): void {
  if (ok) {
    console.log(`  ✅ ${label}`);
    return;
  }
  failures += 1;
  console.error(`  ❌ ${label}`);
  if (detail !== undefined) console.error(`     ${JSON.stringify(detail).slice(0, 700)}`);
}

const ROUTE_ENVS = [
  'OPENROUTER_FREE_API_KEY', 'OPENROUTER_API_KEY', 'OPENROUTER_API_KEY_2', 'OPENROUTER_API_KEY_3', 'OPENROUTER_API_KEY_4', 'OPENROUTER_API_KEY_5',
  'QWEN_API_KEY', 'QWEN_API_KEY_2', 'QWEN_BASE_URL', 'QWEN_MODEL', 'APEX_QWEN_BYOK_ENABLED',
  'GROQ_API_KEY', 'GROQ_API_KEY_2', 'APEX_GROQ_BYOK_ENABLED',
  'GEMINI_API_KEY', 'APEX_GEMINI_BYOK_ENABLED',
  'APEX_PAID_FALLBACK_ENABLED', 'APEX_OPENROUTER_MODEL_POLICY', 'APEX_DAILY_SPEND_USD', 'APEX_SPEND_PACING_ENABLED',
  'APEX_QWEN_REQUEST_CAP', 'APEX_REQUEST_CAP_TOTAL', 'APEX_EMERGENCY_REQUEST_CAP_TOTAL', 'APEX_LLM_REQUEST_TIMEOUT_MS',
];

type Reply = { status: number; message: string };
const UNPAID: Reply = {
  status: 400,
  message:
    'Access denied, please make sure your account is in good standing. For details, see: https://www.alibabacloud.com/help/en/model-studio/error-code#overdue-payment',
};
const SHORT_WAIT: Reply = {
  status: 429,
  message: 'Rate limit reached on tokens per minute (TPM): Limit 8000, Used 6054, Requested 2632. Please try again in 5.145s.',
};
const GONE: Reply = { status: 404, message: 'This model is unavailable for free.' };
const MALFORMED: Reply = { status: 400, message: 'messages.0.content: expected a string' };

type Case = { qwen: Reply; groq: Reply | null; run: (io: CaseIO) => Promise<void> };
type CaseIO = {
  ask: () => Promise<string>;
  qwenCalls: () => number;
  llm: typeof import('../packages/core/src/llm-client.js');
  pf: typeof import('../packages/core/src/provider-failure.js');
};

const CASES: Record<string, Case> = {
  classification: {
    qwen: UNPAID,
    groq: null,
    run: async ({ llm }) => {
      check('an overdue account is recognised from its HTTP 400', llm.isAccountStandingFailure(400, UNPAID.message));
      check('an overdue account cools its own key', llm.shouldCooldownCredential(400, UNPAID.message));
      check('a malformed request is not mistaken for an unpaid account', !llm.isAccountStandingFailure(400, MALFORMED.message));
      check('a malformed request still does not cool the key', !llm.shouldCooldownCredential(400, MALFORMED.message));
    },
  },
  december24: {
    qwen: UNPAID,
    groq: SHORT_WAIT,
    run: async ({ ask, pf, qwenCalls }) => {
      const parked = await ask();
      check('an unpaid account plus a short rate limit parks the task', pf.isLLMCapacityPause(parked), parked);
      check('the parked task carries a time to come back', pf.getLLMCapacityResumeAt(parked) !== null, parked);
      check('the unpaid account was tried once', qwenCalls() === 1, qwenCalls());
      // The provider-wide cooldown is 30s. Only the key's own cooldown can
      // keep the unpaid account quiet after that.
      await new Promise((resolve) => setTimeout(resolve, 31_000));
      await ask();
      check('the unpaid account is not called again half a minute later', qwenCalls() === 1, qwenCalls());
    },
  },
  nothingToWaitFor: {
    qwen: UNPAID,
    groq: null,
    run: async ({ ask, pf }) => {
      const alone = await ask();
      check(
        'an unpaid account with no other route fails for a person to fix',
        pf.isLLMProviderChainFailure(alone) && !pf.isLLMCapacityPause(alone),
        alone,
      );
    },
  },
  withdrawnModel: {
    qwen: GONE,
    groq: SHORT_WAIT,
    run: async ({ ask, pf }) => {
      const gone = await ask();
      check('a withdrawn model plus a short rate limit parks the task', pf.isLLMCapacityPause(gone), gone);
    },
  },
  malformed: {
    qwen: MALFORMED,
    groq: SHORT_WAIT,
    run: async ({ ask, pf }) => {
      const malformed = await ask();
      check('a malformed request still fails instead of waiting forever', pf.isLLMProviderChainFailure(malformed), malformed);
    },
  },
};

/** One case per process: cooldowns are process-wide, so a case that shared a
 * process with another would be decided by its neighbour's cooldown. */
async function runCase(name: string): Promise<void> {
  const spec = CASES[name]!;
  process.env.DATABASE_URL = 'postgres://guard:***@127.0.0.1:9/no_database';
  for (const env of ROUTE_ENVS) delete process.env[env];
  process.env.APEX_LLM_REQUEST_TIMEOUT_MS = '10000';
  process.env.APEX_QWEN_REQUEST_CAP = '100000';
  process.env.APEX_QWEN_BYOK_ENABLED = 'true';
  process.env.QWEN_API_KEY = 'guard-qwen-key';
  if (spec.groq) {
    process.env.APEX_GROQ_BYOK_ENABLED = 'true';
    process.env.GROQ_API_KEY = 'guard-groq-key';
  }
  const dir = mkdtempSync(path.join(tmpdir(), 'apex-unpaid-'));
  process.env.APEX_SPEND_LEDGER_PATH = path.join(dir, 'spend.json');
  process.env.APEX_REQUEST_LEDGER_PATH = path.join(dir, 'requests.json');
  process.env.APEX_TOKEN_LEDGER_PATH = path.join(dir, 'tokens.json');

  let calls = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (!url.endsWith('/chat/completions')) return new Response('{}', { status: 404 });
    const isGroq = url.includes('groq.com');
    if (!isGroq) calls += 1;
    const reply = (isGroq ? spec.groq : spec.qwen) ?? MALFORMED;
    return new Response(JSON.stringify({ error: { message: reply.message } }), {
      status: reply.status,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;

  const llm = (await import(pathToFileURL(path.join(root, 'packages/core/src/llm-client.ts')).href)) as CaseIO['llm'];
  const pf = (await import(pathToFileURL(path.join(root, 'packages/core/src/provider-failure.ts')).href)) as CaseIO['pf'];
  const ask = () =>
    llm
      .createLLMClient(llm.getDefaultLLMConfig('CEO'))
      .complete([{ role: 'user', content: 'ping' }])
      .then(() => 'answered', (e: unknown) => (e instanceof Error ? e.message : String(e)));
  await spec.run({ ask, llm, pf, qwenCalls: () => calls });
  rmSync(dir, { recursive: true, force: true });
  process.exit(failures === 0 ? 0 : 1);
}

async function main(): Promise<void> {
  const only = process.argv[2];
  if (only) return runCase(only);
  console.log('Verifying one unpaid provider cannot turn a short wait into a permanent failure...\n');
  const results = await Promise.all(
    Object.keys(CASES).map(
      (name) =>
        new Promise<number>((resolve) => {
          const child = spawn(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), name], { stdio: 'inherit' });
          child.on('close', (code) => resolve(code ?? 1));
        }),
    ),
  );
  const bad = results.filter((code) => code !== 0).length;
  console.log(bad === 0 ? '\n✅ A dead provider account no longer blocks a retry.\n' : `\n❌ ${bad} case(s) failed.\n`);
  process.exit(bad === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
