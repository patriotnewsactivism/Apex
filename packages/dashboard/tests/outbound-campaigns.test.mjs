import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('Campaigns nav entry is separate from Atlas CRM', () => {
  const app = readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');
  assert.match(app, /id: 'call-campaigns', label: 'Campaigns'/);
  assert.match(app, /OutboundCampaignsPanel/);
});

test('live monitor exposes listen, takeover, test call, and Start', () => {
  const panel = readFileSync(new URL('../src/components/OutboundCampaignsPanel.tsx', import.meta.url), 'utf8');
  assert.match(panel, /Place test call/);
  assert.match(panel, /Listen in browser/);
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
