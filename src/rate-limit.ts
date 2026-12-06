// Token-bucket rate limits for the remote MCP server: one bucket per tenant and one per access token.
//
// State is in memory. That is correct for one server process. With several replicas each keeps its own
// buckets, so the effective limit is the configured limit times the replica count; sharing the buckets
// needs a shared store (PostgreSQL or Redis), which this does not do. Buckets are lost on restart.

export interface BucketConfig {
  /** Largest burst: the bucket's capacity in requests. */
  burst: number;
  /** Sustained rate: requests added back per second. */
  perSecond: number;
}

export interface LimiterConfig {
  tenant: BucketConfig;
  token: BucketConfig;
  /** Buckets kept per kind. The least recently used one is dropped beyond this. */
  maxBuckets?: number;
  now?: () => number;
}

export type Decision =
  { allowed: true } | { allowed: false; scope: 'tenant' | 'token'; retryAfterSeconds: number };

interface Bucket {
  tokens: number;
  at: number;
}

class Buckets {
  readonly map = new Map<string, Bucket>();
  readonly config: BucketConfig;
  private readonly max: number;
  constructor(config: BucketConfig, max: number) {
    this.config = config;
    this.max = max;
  }
  /** The bucket after refilling it to `now`. A new key starts full. */
  peek(key: string, now: number): Bucket {
    const existing = this.map.get(key);
    const bucket = existing ?? { tokens: this.config.burst, at: now };
    bucket.tokens = Math.min(
      this.config.burst,
      bucket.tokens + ((now - bucket.at) / 1000) * this.config.perSecond,
    );
    bucket.at = now;
    // Re-insert so Map order is least recently used first.
    this.map.delete(key);
    this.map.set(key, bucket);
    while (this.map.size > this.max) this.map.delete(this.map.keys().next().value!);
    return bucket;
  }
  /** Seconds until `cost` tokens are available. */
  wait(bucket: Bucket, cost: number): number {
    return Math.max(1, Math.ceil((cost - bucket.tokens) / this.config.perSecond));
  }
}

export function createRateLimiter(config: LimiterConfig) {
  for (const { burst, perSecond } of [config.tenant, config.token])
    if (!(burst >= 1) || !(perSecond > 0) || !Number.isFinite(burst) || !Number.isFinite(perSecond))
      throw new Error('Rate limits need burst >= 1 and perSecond > 0');
  const now = config.now ?? Date.now;
  const max = config.maxBuckets ?? 10_000;
  const tenants = new Buckets(config.tenant, max);
  const tokens = new Buckets(config.token, max);
  return {
    /**
     * Charges `cost` requests to the tenant's bucket and the token's bucket. Both must have room, and
     * a refused call charges neither, so one noisy token cannot drain its tenant's bucket by being refused.
     * Only call this with identities from a verified token.
     */
    check(tenantId: string, tokenId: string, cost = 1): Decision {
      const t = now();
      const tenant = tenants.peek(tenantId, t);
      const token = tokens.peek(tokenId, t);
      if (cost > tenants.config.burst || cost > tokens.config.burst)
        return {
          allowed: false,
          scope: cost > tenants.config.burst ? 'tenant' : 'token',
          retryAfterSeconds: 60,
        };
      if (token.tokens < cost)
        return { allowed: false, scope: 'token', retryAfterSeconds: tokens.wait(token, cost) };
      if (tenant.tokens < cost)
        return { allowed: false, scope: 'tenant', retryAfterSeconds: tenants.wait(tenant, cost) };
      tenant.tokens -= cost;
      token.tokens -= cost;
      return { allowed: true };
    },
  };
}
export type RateLimiter = ReturnType<typeof createRateLimiter>;

function number(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new Error(name + ' must be a positive number');
  return value;
}

/** Defaults: a tenant may burst 60 calls and sustain 5/s; one token may burst 30 and sustain 2/s. */
export function limiterFromEnv(env: Record<string, string | undefined>): RateLimiter {
  return createRateLimiter({
    tenant: {
      burst: number(env, 'MCP_RATE_TENANT_BURST', 60),
      perSecond: number(env, 'MCP_RATE_TENANT_PER_SECOND', 5),
    },
    token: {
      burst: number(env, 'MCP_RATE_TOKEN_BURST', 30),
      perSecond: number(env, 'MCP_RATE_TOKEN_PER_SECOND', 2),
    },
  });
}
