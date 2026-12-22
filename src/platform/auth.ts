import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { DbPool } from './db.js';

const CUSTOMER_KEY_PREFIX_TAG = 'sk_live_';
const CUSTOMER_KEY_RANDOM_BYTES = 24;
const STORED_PREFIX_LENGTH = 12;

export interface GeneratedApiKey {
  readonly plaintextKey: string;
  readonly keyPrefix: string;
  readonly keyHash: string;
}

/**
 * Hashes an API key with SHA-256.
 *
 * WHY: API keys are high-entropy random tokens (unlike user-chosen passwords), so a
 * fast cryptographic hash prevents a database dump from revealing usable credentials
 * while still allowing O(1) indexed lookup by hash on every authenticated request.
 */
export function hashApiKey(rawKey: string): string {
  return createHash('sha256').update(rawKey, 'utf8').digest('hex');
}

export function generateCustomerApiKey(): GeneratedApiKey {
  const randomPart = randomBytes(CUSTOMER_KEY_RANDOM_BYTES).toString('hex');
  const plaintextKey = `${CUSTOMER_KEY_PREFIX_TAG}${randomPart}`;
  return {
    plaintextKey,
    keyPrefix: plaintextKey.slice(0, STORED_PREFIX_LENGTH),
    keyHash: hashApiKey(plaintextKey),
  };
}

export function extractApiKey(headers: FastifyRequest['headers']): string | null {
  const headerKey = headers['x-api-key'];
  if (typeof headerKey === 'string' && headerKey.trim().length > 0) {
    return headerKey.trim();
  }

  const authHeader = headers.authorization;
  if (typeof authHeader === 'string' && authHeader.toLowerCase().startsWith('bearer ')) {
    const token = authHeader.slice(7).trim();
    return token.length > 0 ? token : null;
  }

  return null;
}

/**
 * Compares two secrets in constant time by comparing their fixed-length SHA-256 digests,
 * avoiding both timing side-channels and length-leakage from timingSafeEqual preconditions.
 */
export function verifyOperatorKey(providedKey: string, expectedKey: string): boolean {
  const providedDigest = createHash('sha256').update(providedKey, 'utf8').digest();
  const expectedDigest = createHash('sha256').update(expectedKey, 'utf8').digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

export function createOperatorAuthHook(operatorApiKey: string) {
  return async function requireOperatorKey(
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> {
    const provided = extractApiKey(request.headers);
    if (!provided || !verifyOperatorKey(provided, operatorApiKey)) {
      await reply.code(401).send({ error: 'Unauthorized: valid operator API key required' });
    }
  };
}

export interface AuthenticatedCustomer {
  readonly customerId: string;
  readonly apiKeyId: string;
}

export async function authenticateCustomerKey(
  pool: DbPool,
  rawKey: string,
): Promise<AuthenticatedCustomer | null> {
  const keyHash = hashApiKey(rawKey);
  const result = await pool.query<{ id: string; customer_id: string }>(
    `SELECT id, customer_id
     FROM platform.api_keys
     WHERE key_hash = $1 AND revoked_at IS NULL
     LIMIT 1`,
    [keyHash],
  );
  const row = result.rows[0];
  if (!row) {
    return null;
  }
  return {
    apiKeyId: row.id,
    customerId: row.customer_id,
  };
}
