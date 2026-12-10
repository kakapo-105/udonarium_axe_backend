import { afterAll, beforeAll, inject } from 'vitest';

import { connectRedis, keyOf } from '../../src/server/redis.js';
import type { Redis } from '../../src/server/redis.js';

/** The tests' Redis. `docker compose up -d redis` locally, and a service container on CI. */
export const REDIS_URL = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';

/**
 * A Redis prefix of its own, so a test does not mix with other tests that use the same Redis. It goes
 * under this run's prefix, whose keys are taken out when the run ends (test/global-setup.ts).
 */
export const testPrefix = () => `${inject('redisRunPrefix')}${crypto.randomUUID()}:`;

/** Names keys under a prefix of a test's own. */
export const freshKey = () => keyOf(testPrefix());

/** The Redis connection used within a file. It is closed at the end. */
export const useRedis = (): { readonly redis: Redis } => {
  const holder = {} as { redis: Redis };
  beforeAll(async () => {
    holder.redis = await connectRedis(REDIS_URL);
  });
  afterAll(() => {
    holder.redis.destroy();
  });
  return holder;
};
