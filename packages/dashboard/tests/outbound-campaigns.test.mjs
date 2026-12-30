import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('Campaigns nav entry is separate from Atlas CRM', () => {
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.match(app, /id: 'call-campaigns', label: 'Campaigns'/);
  assert.match(app, /OutboundCampaignsPanel/);
});

test('live calls expose independent browser and Daniel mute controls', () => {
  const panel = readFileSync(new URL('../src/components/OutboundCampaignsPanel.tsx', import.meta.url), 'utf8');
  const controls = readFileSync(new URL('../src/components/LiveCallMuteControls.tsx', import.meta.url), 'utf8');
  assert.match(panel, /<LiveCallMuteControls campaignId=\{campaignId\} callId=\{call\.id\}/);
  assert.match(controls, /Mute my audio/);
  assert.match(controls, /Unmute my audio/);
  assert.match(controls, /Mute Daniel/);
  assert.match(controls, /Unmute Daniel/);
  assert.match(controls, /api\.outboundCampaigns\.mute/);
});

test('live monitor exposes listen, takeover, test call, and Start', () => {
  const panel = readFileSync(new URL('../src/components/OutboundCampaignsPanel.tsx', import.meta.url), 'utf8');
  assert.match(panel, /Place test call/);
  const liveControls = readFileSync(new URL('../src/components/LiveCallMuteControls.tsx', import.meta.url), 'utf8');
  assert.match(panel, /<LiveCallMuteControls/);
  assert.match(liveControls, /Listen in browser/);
  assert.match(panel, /Join \/ Take over/);
  assert.match(panel, /never auto-starts/);
  assert.match(panel, /Wait for them to say hello first/);
  assert.match(panel, /Archie/);
  assert.match(panel, /Jameson/);
  assert.match(panel, /Corey/);
  assert.match(panel, /Ring timeout/);
  assert.match(panel, /Max call length/);
  assert.match(panel, /Callback number/);
  assert.match(panel, /Website contact/);
  assert.match(panel, /Speaking rate/);
  assert.match(panel, /Send follow-up email/);
  assert.match(panel, /Follow-up signature phone/);
  assert.doesNotMatch(panel, /646-0065[\s\S]{0,40}Following up/);
  assert.doesNotMatch(panel, /Tyler/);
});
test('Daniel automatic QA and live coaching are connected and disabled by separate switches', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const script = fileURLToPath(new URL('../../../scripts/verify-daniel-qa.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [script], { encoding: 'utf8', env: { PATH: process.env.PATH || '' } });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});
