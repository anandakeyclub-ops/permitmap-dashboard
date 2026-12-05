// Owner-only quarantine receipt for subscription-binding holds. OFFLINE: pure logic + an injectable store; nothing here
// is wired to a live store (no suitable existing durable store/role exists in this repo; see docs/binding-hold-quarantine.md).
// A receipt is VISIBILITY only: it never mutates entitlements, never auto-resolves or replays, and the webhook still
// answers 500 so Stripe retries. Stores sanitized ids/codes only: never raw payloads, emails, names or tokens.
import { createHash, randomUUID } from 'node:crypto';

export const HOLD_REASONS = new Set([
  'fresh_read_mismatch', 'customer_mismatch', 'metadata_identity_conflict', 'fresh_identity_absent',
  'identity_missing_or_malformed', 'clerk_read_unavailable', 'clerk_read_failed', 'unproven_binding',
  'invoice_subscription_ref_conflict', 'invoice_subscription_ref_malformed',
  'invoice_retrieved_subscription_mismatch', 'invoice_customer_mismatch',
]);
// Field-specific: a customer id is never accepted as an event id, an event id never as a subscription id, etc.
const EVENT_ID = /^evt_[A-Za-z0-9]{1,64}$/;
const SUB_ID = /^sub_[A-Za-z0-9]{1,64}$/;
const CUS_ID = /^cus_[A-Za-z0-9]{1,64}$/;
const EVENT_TYPE = /^[a-z_]+(\.[a-z_]+){1,3}$/;
const clean = (v: unknown, re: RegExp): string | null => (typeof v === 'string' && re.test(v) ? v : null);

export interface QuarantineInput { eventId: string | null; eventType: string | null; reason: string; subscriptionId?: string; customerId?: string }
export interface QuarantineRecord {
  key: string; event_id: string | null; event_type: string | null; reason: string;
  subscription_id: string | null; customer_id: string | null;
  identified: boolean; // (a valid event, subscription or customer id was present) false => no valid event/subscription/customer id: kept as its own row, never merged with another event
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
  const event_id = clean(i.eventId, EVENT_ID), event_type = clean(i.eventType, EVENT_TYPE);
  const subscription_id = clean(i.subscriptionId, SUB_ID), customer_id = clean(i.customerId, CUS_ID);
  const identified = !!(event_id || subscription_id || customer_id);
  // Typed tuple serialized with JSON (no delimiter ambiguity), then one-way hashed: raw text is never stored.
  const h = (...p: unknown[]) => createHash('sha256').update(JSON.stringify(p.map(x => (typeof x === 'string' ? x : null)))).digest('hex').slice(0, 32);
  const rawEvent = typeof i.eventId === 'string' && i.eventId ? i.eventId : null;
  let key: string;
  if (event_id) key = h('e', event_id, reason);                                  // known event: Stripe retries collapse
  else if (rawEvent) key = h('m', rawEvent, i.subscriptionId, i.customerId, i.eventType, reason); // malformed event id: identical retries collapse, distinct ones never merge, even for the same object
  else key = randomUUID().replace(/-/g, '');                                     // no event id at all: a known object does not prove it is the same event, so never merge
  return { key, event_id, event_type, reason, subscription_id, customer_id, identified, status: 'open' };
}

// Persistence failure PROPAGATES (callers must keep answering 500); it is never turned into an acknowledgement.
export function makeQuarantineSink(store: QuarantineStore, clock: () => Date = () => new Date()) {
  return { record: async (i: QuarantineInput): Promise<{ identified: boolean }> => { const r = sanitize(i); await store.upsert(r, clock().toISOString()); return { identified: r.identified }; } };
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
