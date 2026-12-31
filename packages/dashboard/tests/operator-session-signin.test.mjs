import test from 'node:test';
import assert from 'node:assert/strict';
import { api } from '../src/lib/api.ts';

function setup({ status, error }) {
  const store = new Map([['apex_token', 'bearer-token'], ['apex_operator_session', 'expired-operator-session']]);
  const events = [];
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, v),
    removeItem: (k) => store.delete(k),
  };
  globalThis.window = {
    dispatchEvent: (ev) => { events.push(ev.type); return true; },
  };
  globalThis.fetch = async () => new Response(JSON.stringify({ error }), { status });
  return { store, events };
}

test('expired campaign operator-session 403 opens the dashboard sign-in screen', async () => {
  const { store, events } = setup({ status: 403, error: 'Sign in on the dashboard to change or start a campaign.' });
  await assert.rejects(() => api.outboundCampaigns.testCall('c1', '18328804970', 'l1'), /Sign in on the dashboard/);
  assert.deepEqual(events, ['apex:unauthorized']);
  assert.equal(store.has('apex_operator_session'), false);
  assert.equal(store.has('apex_token'), false);
});

test('unrelated 403 campaign refusal does not force sign-out', async () => {
  const { store, events } = setup({ status: 403, error: 'Kill switch is active' });
  await assert.rejects(() => api.outboundCampaigns.start('c1'), /Kill switch is active/);
  assert.deepEqual(events, []);
  assert.equal(store.get('apex_operator_session'), 'expired-operator-session');
});
