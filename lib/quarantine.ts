// Owner-only quarantine receipt for subscription-binding holds. OFFLINE: pure logic + an injectable store; nothing here
// is wired to a live store (no suitable existing durable store/role exists in this repo; see docs/binding-hold-quarantine.md).
// A receipt is VISIBILITY only: it never mutates entitlements, never auto-resolves or replays, and the webhook still
// answers 500 so Stripe retries. Stores sanitized ids/codes only: never raw payloads, emails, names or tokens.
import { createHash } from 'node:crypto';

export const HOLD_REASONS = new Set([
  'fresh_read_mismatch', 'customer_mismatch', 'metadata_identity_conflict', 'fresh_identity_absent',
  'identity_missing_or_malformed', 'clerk_read_unavailable', 'clerk_read_failed', 'unproven_binding',
  'invoice_subscription_ref_conflict', 'invoice_subscription_ref_malformed',
  'invoice_retrieved_subscription_mismatch', 'invoice_customer_mismatch',
]);
const STRIPE_ID = /^(evt|sub|cus|in)_[A-Za-z0-9]{1,64}$/;
const EVENT_TYPE = /^[a-z_]+(\.[a-z_]+){1,3}$/;
const clean = (v: unknown, re: RegExp): string | null => (typeof v === 'string' && re.test(v) ? v : null);

export interface QuarantineInput { eventId: string | null; eventType: string | null; reason: string; subscriptionId?: string; customerId?: string }
export interface QuarantineRecord {
  key: string; event_id: string | null; event_type: string | null; reason: string;
  subscription_id: string | null; customer_id: string | null;
  first_seen: string; last_seen: string; retry_count: number; status: 'open';
}
export interface QuarantineStore {
  // Atomic and idempotent per key: first call inserts (retry_count 1), later calls bump retry_count + last_seen.
  upsert(rec: Omit<QuarantineRecord, 'first_seen' | 'last_seen' | 'retry_count'>, now: string): Promise<void>;
  list(): Promise<QuarantineRecord[]>;
}
export interface Actor { role: string; org: string | null }
export class ForbiddenError extends Error { constructor() { super('forbidden'); this.name = 'ForbiddenError'; } }

export function sanitize(i: QuarantineInput): Omit<QuarantineRecord, 'first_seen' | 'last_seen' | 'retry_count'> {
  const reason = HOLD_REASONS.has(i.reason) ? i.reason : 'unclassified';
  const event_id = clean(i.eventId, STRIPE_ID), event_type = clean(i.eventType, EVENT_TYPE);
  const subscription_id = clean(i.subscriptionId, STRIPE_ID), customer_id = clean(i.customerId, STRIPE_ID);
  // Idempotency key = same event + same reason (Stripe retries of one event collapse into one row). Without an event id
  // fall back to the sanitized object ids so unidentified retries still collapse rather than multiply.
  const key = createHash('sha256').update([event_id ?? '', reason, event_id ? '' : `${subscription_id ?? ''}|${customer_id ?? ''}`].join('|')).digest('hex').slice(0, 32);
  return { key, event_id, event_type, reason, subscription_id, customer_id, status: 'open' };
}

// Persistence failure PROPAGATES (callers must keep answering 500); it is never turned into an acknowledgement.
export function makeQuarantineSink(store: QuarantineStore, clock: () => Date = () => new Date()) {
  return { record: async (i: QuarantineInput) => { await store.upsert(sanitize(i), clock().toISOString()); } };
}

// Owner-only read: explicit role AND the configured owner org; anything else is denied.
export async function listQuarantine(store: QuarantineStore, actor: Actor | null, ownerOrg: string): Promise<QuarantineRecord[]> {
  if (!actor || actor.role !== 'owner' || !ownerOrg || actor.org !== ownerOrg) throw new ForbiddenError();
  return store.list();
}

// Test/offline store with the same contract a real store must satisfy.
export function memoryQuarantineStore(opts: { failWrites?: () => boolean } = {}): QuarantineStore & { rows: Map<string, QuarantineRecord> } {
  const rows = new Map<string, QuarantineRecord>();
  return {
    rows,
    async upsert(rec, now) {
      if (opts.failWrites?.()) throw new Error('store unavailable');
      const cur = rows.get(rec.key);
      if (cur) rows.set(rec.key, { ...cur, last_seen: now, retry_count: cur.retry_count + 1 });
      else rows.set(rec.key, { ...rec, first_seen: now, last_seen: now, retry_count: 1 });
    },
    async list() { return [...rows.values()].map(r => ({ ...r })); },
  };
}
