import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import express from 'express';
import { request } from 'node:http';
import { readFileSync } from 'node:fs';

const mock = vi.hoisted(() => ({ validSession: false, sendable: vi.fn(), open: vi.fn(), allowed: vi.fn(), record: vi.fn() }));
vi.mock('../operator-session.js', () => ({ operatorDashboardSessionValid: async () => mock.validSession }));
vi.mock('@workspace/db', () => ({
  db: { select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ value: JSON.stringify({ defaultOperatorNumber: '+18328804970' }) }] }) }) }) },
  integrationSettings: { key: 'key' }, callBridgeSessions: {},
}));
vi.mock('@workspace/core', () => ({
  SendBlockedError: class extends Error {}, assertContactSendable: mock.sendable, commitSendRecord: vi.fn(),
  openOutboundSendJob: mock.open, assertSendAllowed: mock.allowed, recordOutboundSendResult: mock.record,
  registerSendTransport: vi.fn(),
}));
vi.mock('../routes/sales-ops.js', () => ({ normalizeE164: (x: unknown) => typeof x === 'string' ? x : null }));

import { createCallBridgeRouter } from '../routes/call-bridge.js';
import { MARCUS_REHEARSAL_ASSISTANT, MARCUS_VOICE } from '../marcus-rehearsal.js';

async function post(): Promise<{ status: number; body: string }> {
  const app = express(); app.use(express.json()); app.use('/api/call-bridge', createCallBridgeRouter());
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const port = (server.address() as { port: number }).port;
  try {
    return await new Promise((resolve, reject) => {
      const req = request({ hostname: '127.0.0.1', port, path: '/api/call-bridge/dialer/marcus-rehearsal', method: 'POST' }, (res) => {
        let body = ''; res.on('data', chunk => { body += chunk; }); res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      });
      req.on('error', reject); req.end();
    });
  } finally { server.close(); }
}

describe('Marcus rehearsal route', () => {
  const instructions = readFileSync(new URL('./fixtures/marcus-supporter-rehearsal.txt', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  beforeEach(() => {
    vi.stubEnv('TELNYX_API_KEY', 'test-only');
    vi.stubEnv('APEX_FRONT_DESK_NUMBER', '+18323071234');
    mock.validSession = true; mock.sendable.mockResolvedValue(undefined);
    mock.open.mockResolvedValue({ jobId: 'job' }); mock.allowed.mockResolvedValue({ id: 'recipient' }); mock.record.mockResolvedValue(undefined);
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.clearAllMocks(); });
  it('rejects an admin request without an operator session before dialing', async () => {
    mock.validSession = false; const fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher);
    expect((await post()).status).toBe(403); expect(fetcher).not.toHaveBeenCalled(); expect(mock.open).not.toHaveBeenCalled();
  });
  it('blocks an assistant with a changed script before opening a send', async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({ id: MARCUS_REHEARSAL_ASSISTANT, instructions: 'changed' }), { status: 200 })); vi.stubGlobal('fetch', fetcher);
    expect((await post()).status).toBe(409); expect(mock.open).not.toHaveBeenCalled(); expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('checks the safeguard before making exactly one recorded call to the saved operator number', async () => {
    const assistant = { id: MARCUS_REHEARSAL_ASSISTANT, instructions, greeting: '', voice_settings: { voice: MARCUS_VOICE }, telephony_settings: { recording_settings: { enabled: true } } };
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify(assistant), { status: 200 })).mockResolvedValueOnce(new Response(JSON.stringify({ call_sid: 'test-call' }), { status: 201 })); vi.stubGlobal('fetch', fetcher);
    const result = await post(); expect(result.status).toBe(201); expect(fetcher).toHaveBeenCalledTimes(2);
    expect(mock.allowed.mock.invocationCallOrder[0]).toBeLessThan(fetcher.mock.invocationCallOrder[1]);
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toMatchObject({ To: '+18328804970', Record: true, AIAssistantId: MARCUS_REHEARSAL_ASSISTANT });
    expect(mock.record).toHaveBeenCalledWith('job', 'recipient', 'sent', 'test-call');
  });
  it('does not dial when the send safeguard blocks the call', async () => {
    const assistant = { id: MARCUS_REHEARSAL_ASSISTANT, instructions, greeting: '', voice_settings: { voice: MARCUS_VOICE }, telephony_settings: { recording_settings: { enabled: true } } };
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify(assistant), { status: 200 })); vi.stubGlobal('fetch', fetcher);
    mock.allowed.mockRejectedValueOnce(new Error('Blocked'));
    expect((await post()).status).toBe(409); expect(fetcher).toHaveBeenCalledTimes(1);
  });
  it('does not retry or mark a timed-out dial failed when its outcome is unknown', async () => {
    const assistant = { id: MARCUS_REHEARSAL_ASSISTANT, instructions, greeting: '', voice_settings: { voice: MARCUS_VOICE }, telephony_settings: { recording_settings: { enabled: true } } };
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify(assistant), { status: 200 })).mockRejectedValueOnce(new Error('timeout')); vi.stubGlobal('fetch', fetcher);
    const result = await post(); expect(result.status).toBe(502); expect(result.body).toContain('unknown');
    expect(fetcher).toHaveBeenCalledTimes(2); expect(mock.record).not.toHaveBeenCalled();
  });
});
