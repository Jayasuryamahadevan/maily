import { describe, expect, it } from 'vitest';
import { snsTimestampProblem, SNS_MAX_MESSAGE_AGE_MS, type SnsMessage } from './feedback.js';

const at = (ms: number) => ({ Type: 'Notification', Timestamp: new Date(ms).toISOString() }) as unknown as SnsMessage;

describe('snsTimestampProblem', () => {
  const now = Date.parse('2026-09-28T12:00:00Z');
  it('accepts fresh messages, including SNS retries within the window', () => {
    expect(snsTimestampProblem(at(now - 60_000), now)).toBeNull();
    expect(snsTimestampProblem(at(now - SNS_MAX_MESSAGE_AGE_MS + 1000), now)).toBeNull();
    expect(snsTimestampProblem(at(now + 60_000), now)).toBeNull();
  });
  it('rejects replays, far-future and missing timestamps', () => {
    expect(snsTimestampProblem(at(now - SNS_MAX_MESSAGE_AGE_MS - 1000), now)).toBe('stale');
    expect(snsTimestampProblem(at(now + 3600_000), now)).toBe('future');
    expect(snsTimestampProblem({ Type: 'Notification' } as unknown as SnsMessage, now)).toBe('missing');
  });
});
