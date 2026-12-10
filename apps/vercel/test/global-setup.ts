import { createClient } from 'redis';
import type { TestProject } from 'vitest/node';

declare module 'vitest' {
  export interface ProvidedContext {
    /** The Redis prefix of this run. Each test makes its own prefix under it (testPrefix). */
    redisRunPrefix: string;
  }
}

/**
 * The tests use Redis. When it cannot be reached, stops and says how to start one. Each run keeps its
 * keys under a prefix of its own and takes them out at the end, so the local Redis does not fill up
 * run after run (it once held 1.5 GB of keys left by earlier runs, and its snapshots of them held up
 * the disk). A run that is killed leaves its keys; `docker compose down -v` in apps/vercel clears them.
 */
export default async (project: TestProject) => {
  const url = process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';
  const redis = createClient({ url, socket: { reconnectStrategy: false, connectTimeout: 2000 } });
  redis.on('error', () => undefined);
  try {
    await redis.connect();
    await redis.ping();
  } catch {
    if (redis.isOpen) redis.destroy();
    throw new Error(`The tests need Redis at ${url}. Start one with \`docker compose up -d redis\` in apps/vercel.`);
  }
  const prefix = `test:${crypto.randomUUID()}:`;
  project.provide('redisRunPrefix', prefix);
  return async () => {
    try {
      for await (const keys of redis.scanIterator({ MATCH: `${prefix}*`, COUNT: 1000 })) {
        if (keys.length > 0) await redis.unlink(keys);
      }
    } finally {
      redis.destroy();
    }
  };
};
