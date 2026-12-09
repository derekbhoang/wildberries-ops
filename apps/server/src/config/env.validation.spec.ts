import { describe, expect, it } from 'vitest';
import { envSchema } from './env.validation.js';

const env = {
  WB_API_KEY: 'wb-test-token',
  OPENAI_API_KEY: 'openai-test-token',
  OPENAI_REPLY_MODEL: 'test-model',
};

describe('envSchema', () => {
  it('trims required settings and defaults to port 3000', () => {
    expect(
      envSchema.parse({
        WB_API_KEY: '  wb-test-token  ',
        OPENAI_API_KEY: '  openai-test-token  ',
        OPENAI_REPLY_MODEL: '  test-model  ',
        UNRELATED: 'ignored',
      }),
    ).toEqual({
      ...env,
      PORT: 3000,
      REVIEW_RESCAN_LOOKBACK_DAYS: 7,
      REVIEW_RESCAN_INTERVAL_MINUTES: 360,
      REVIEW_RESCAN_REQUEST_INTERVAL_MINUTES: 1,
      REVIEW_DRAFT_WORKER_ENABLED: false,
      REVIEW_REPLY_APPROVALS_ENABLED: false,
    });
  });

  it('accepts a configured rescan lookback and intervals', () => {
    const config = envSchema.parse({
      ...env,
      REVIEW_RESCAN_LOOKBACK_DAYS: '14',
      REVIEW_RESCAN_INTERVAL_MINUTES: '120',
      REVIEW_RESCAN_REQUEST_INTERVAL_MINUTES: '3',
    });
    expect(config).toMatchObject({
      REVIEW_RESCAN_LOOKBACK_DAYS: 14,
      REVIEW_RESCAN_INTERVAL_MINUTES: 120,
      REVIEW_RESCAN_REQUEST_INTERVAL_MINUTES: 3,
    });
  });

  it('caps the rescan lookback at 30 days', () => {
    expect(
      envSchema.safeParse({ ...env, REVIEW_RESCAN_LOOKBACK_DAYS: '30' })
        .success,
    ).toBe(true);
    expect(
      envSchema.safeParse({ ...env, REVIEW_RESCAN_LOOKBACK_DAYS: '31' })
        .success,
    ).toBe(false);
  });

  it.each(['WB_API_KEY', 'OPENAI_API_KEY', 'OPENAI_REPLY_MODEL'])(
    'requires a nonempty %s',
    (key) => {
      for (const value of [undefined, '', '   ', 123]) {
        expect(envSchema.safeParse({ ...env, [key]: value })).toMatchObject({
          success: false,
          error: { issues: [{ path: [key], message: 'is required' }] },
        });
      }
    },
  );

  it.each([
    [' 3001 ', 3001],
    ['0', 0],
    ['65535', 65_535],
  ])('parses port %j as a number', (value, expected) => {
    expect(envSchema.parse({ ...env, PORT: value }).PORT).toBe(expected);
  });

  it.each(['', '   ', '-1', '65536', '1.5', '1e3', '0xFF', 'api.sock'])(
    'rejects invalid port %j',
    (value) => {
      expect(envSchema.safeParse({ ...env, PORT: value })).toMatchObject({
        success: false,
        error: { issues: [{ path: ['PORT'] }] },
      });
    },
  );
});
