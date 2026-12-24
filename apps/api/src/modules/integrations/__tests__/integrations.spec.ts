import { describe, expect, it } from 'vitest';
import { formatSlackIncidentPayload } from '../integrations.service.js';

describe('Phase 6: Slack Notification Formatter', () => {
  it('formats Slack Block Kit payload with incident metadata', () => {
    const msg = formatSlackIncidentPayload({
      incidentNumber: 7,
      title: 'Elevated 5xx on user-service',
      severity: 'high',
      status: 'triggered',
      url: 'https://nexus.example.test/orgs/1/incidents/7',
    });
    expect(msg.text).toContain('[NEXUS] HIGH Incident #7');
    expect(msg.blocks.length).toBe(2);
  });
});
