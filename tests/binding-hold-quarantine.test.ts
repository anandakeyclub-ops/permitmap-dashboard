import { describe, it, expect } from 'vitest';
import { handleWebhook } from '../lib/provisioning';
import { makeQuarantineSink, memoryQuarantineStore, listQuarantine, sanitize, ForbiddenError } from '../lib/quarantine';
import { makeWorld, ev, PRICE } from './_entitlement-harness';

function conflictWorld() {
  const w = makeWorld();
  w.users.get('user_1').publicMetadata = { tier: 'pro', billing_status: 'active', stripe_customer_id: 'cus_1', stripe_subscription_id: 'sub_A' };
  w.users.set('user_other', { id: 'user_other', email: 'o@x.com', publicMetadata: {} });
  w.setSub('sub_C', { status: 'active', price: PRICE.pro, metadata: { clerk_user_id: 'user_other' } });
  return w;
}
const run = (w: any, event: any, quarantine?: any) => handleWebhook({ stripe: { ...w.stripe, webhooks: { constructEvent: () => event } }, clerk: w.clerk, body: 'x', sig: 'x', secret: 'x', emit: w.emit, alert: w.alert, quarantine });

describe('binding-hold quarantine receipt', () => {
  it('a hold records one sanitized receipt, answers 500, and mutates nothing', async () => {
    const w = conflictWorld(); const store = memoryQuarantineStore(); const snap = JSON.stringify([...w.users.entries()]);
    const r = await run(w, ev('customer.subscription.updated', w.sub('sub_C'), 10), makeQuarantineSink(store, () => new Date('2026-12-05T12:00:00Z')));
    expect(r.status).toBe(500);
    const rows = await store.list(); expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ event_type: 'customer.subscription.updated', reason: 'unproven_binding', subscription_id: 'sub_C', customer_id: 'cus_1', identified: true, retry_count: 1, status: 'open', first_seen: '2026-12-05T12:00:00.000Z' });
    expect(w.clerkWrites()).toBe(0); expect(w.stripeUpdates).toEqual([]); expect(w.emits).toEqual([]); expect(JSON.stringify([...w.users.entries()])).toBe(snap);
    expect(JSON.stringify(rows)).not.toMatch(/@|user_other|user_1|secret|token/i);
  });
  it('Stripe retries / duplicate and concurrent deliveries of one event collapse into one row with a retry count', async () => {
    const w = conflictWorld(); const store = memoryQuarantineStore(); const q = makeQuarantineSink(store); const e = ev('customer.subscription.updated', w.sub('sub_C'), 10);
    await Promise.all([run(w, e, q), run(w, e, q), run(w, e, q)]); await run(w, e, q);
    const rows = await store.list(); expect(rows).toHaveLength(1); expect(rows[0].retry_count).toBe(4);
  });
  it('different reasons / events are separate rows', async () => {
    const w = conflictWorld(); const store = memoryQuarantineStore(); const q = makeQuarantineSink(store);
    await run(w, ev('customer.subscription.updated', w.sub('sub_C'), 10), q); await run(w, ev('customer.subscription.updated', w.sub('sub_C'), 11), q);
    expect((await store.list())).toHaveLength(2);
  });
  it('store outage: still 500 (no false acknowledgement), persistence failure is alerted, nothing mutated', async () => {
    const w = conflictWorld(); const store = memoryQuarantineStore({ failWrites: () => true });
    const r = await run(w, ev('customer.subscription.updated', w.sub('sub_C'), 10), makeQuarantineSink(store));
    expect(r.status).toBe(500); expect(w.alerts.map(a => a.kind)).toContain('quarantine_persist_failed'); expect(w.clerkWrites()).toBe(0);
  });
  it('the sink itself propagates store failure (never swallowed there)', async () => {
    await expect(makeQuarantineSink(memoryQuarantineStore({ failWrites: () => true })).record({ eventId: 'evt_1', eventType: 'invoice.paid', reason: 'unproven_binding' })).rejects.toThrow(/unavailable/);
  });
  it('non-hold errors and successful events create no receipt; without a sink behavior is unchanged', async () => {
    const w = makeWorld(); w.setSub('sub_A', { status: 'active', price: PRICE.pro }); const store = memoryQuarantineStore();
    const ok = await run(w, ev('customer.subscription.updated', w.sub('sub_A'), 10), makeQuarantineSink(store)); expect(ok.status).toBe(200);
    w.failRetrieve = true; const bad = await run(w, ev('customer.subscription.updated', w.sub('sub_A'), 11), makeQuarantineSink(store)); expect(bad.status).toBe(500);
    expect(await store.list()).toHaveLength(0);
    const w2 = conflictWorld(); expect((await run(w2, ev('customer.subscription.updated', w2.sub('sub_C'), 10))).status).toBe(500);
  });
  it('redaction: malformed ids/types become null, unknown reasons become unclassified, no raw text survives', () => {
    const s = sanitize({ eventId: 'evt_1; DROP', eventType: 'x@y.com', reason: 'free text with a@b.com', subscriptionId: 'sub_ok1', customerId: 'cus bad' });
    expect(s).toMatchObject({ event_id: null, event_type: null, reason: 'unclassified', subscription_id: 'sub_ok1', customer_id: null, identified: true });
    expect(JSON.stringify(s)).not.toMatch(/@|DROP|free text/);
  });
  it('field-specific ids: swapped prefixes are rejected, not accepted under another field', () => {
    const s = sanitize({ eventId: 'cus_Synthetic', eventType: 'invoice.paid', reason: 'unproven_binding', subscriptionId: 'evt_Synthetic', customerId: 'sub_Synthetic' });
    expect(s).toMatchObject({ event_id: null, subscription_id: null, customer_id: null, identified: false });
    const ok = sanitize({ eventId: 'evt_1', eventType: 'invoice.paid', reason: 'unproven_binding', subscriptionId: 'sub_1', customerId: 'cus_1' });
    expect(ok).toMatchObject({ event_id: 'evt_1', subscription_id: 'sub_1', customer_id: 'cus_1', identified: true });
  });
  it('unidentifiable events are not coalesced: distinct malformed ids stay separate, identical retries collapse, absent ids never merge; all alerted and 500', async () => {
    const store = memoryQuarantineStore(); const q = makeQuarantineSink(store);
    const r = (eventId: any) => q.record({ eventId, eventType: 'invoice.paid', reason: 'unproven_binding' });
    await r('bad one'); await r('bad two'); await r('bad one');          // 2 distinct malformed, 1 repeat
    await r(null); await r(null);                                          // nothing to identify: separate rows
    const rows = await store.list(); expect(rows).toHaveLength(4);
    expect(rows.every(x => x.identified === false && x.event_id === null)).toBe(true);
    expect(rows.find(x => x.retry_count === 2)).toBeTruthy();
    expect(JSON.stringify(rows)).not.toMatch(/bad one|bad two/);
  });
  it('valid retry of the same event is stable; distinct valid events stay distinct', async () => {
    const store = memoryQuarantineStore(); const q = makeQuarantineSink(store);
    for (const id of ['evt_1', 'evt_1', 'evt_2']) await q.record({ eventId: id, eventType: 'invoice.paid', reason: 'unproven_binding', subscriptionId: 'sub_1', customerId: 'cus_1' });
    const rows = await store.list(); expect(rows).toHaveLength(2); expect(rows.find(x => x.event_id === 'evt_1')!.retry_count).toBe(2);
  });
  it('handleWebhook: an unidentifiable hold still answers 500 and raises quarantine_unidentified_event', async () => {
    const w = conflictWorld(); const store = memoryQuarantineStore();
    const e = ev('customer.subscription.updated', w.sub('sub_C'), 10); (e as any).id = 'not an event id';
    const bad = { ...w.sub('sub_C'), id: 'sub bad', customer: 'cus bad' }; (e as any).data.object = bad; w.subs.set('sub bad', bad);
    const res = await run(w, e, makeQuarantineSink(store));
    expect(res.status).toBe(500); expect(w.alerts.map(a => a.kind)).toContain('quarantine_unidentified_event');
    expect(w.clerkWrites()).toBe(0); expect((await store.list())[0]).toMatchObject({ identified: false });
  });
  it('residual aliasing: distinct malformed event ids on the SAME object stay separate; missing event id + same object never merges', async () => {
    const store = memoryQuarantineStore(); const q = makeQuarantineSink(store);
    const base = { eventType: 'invoice.paid', reason: 'customer_mismatch', subscriptionId: 'sub_A', customerId: 'cus_1' };
    await q.record({ ...base, eventId: 'bad1' }); await q.record({ ...base, eventId: 'bad2' }); await q.record({ ...base, eventId: 'bad1' });
    expect(await store.list()).toHaveLength(2);
    const s2 = memoryQuarantineStore(); const q2 = makeQuarantineSink(s2);
    await q2.record({ ...base, eventId: null }); await q2.record({ ...base, eventId: null });
    const rows = await s2.list(); expect(rows).toHaveLength(2); expect(rows.every(r => r.subscription_id === 'sub_A' && r.event_id === null)).toBe(true);
  });
  it('delimiter-ambiguous malformed tuples do not collide', async () => {
    const store = memoryQuarantineStore(); const q = makeQuarantineSink(store);
    await q.record({ eventId: 'bad|a', subscriptionId: 'b', eventType: 'invoice.paid', reason: 'unproven_binding' });
    await q.record({ eventId: 'bad', subscriptionId: 'a|b', eventType: 'invoice.paid', reason: 'unproven_binding' });
    expect(await store.list()).toHaveLength(2);
  });
  it('valid event dedup preserved alongside the above; no raw malformed text is persisted', async () => {
    const store = memoryQuarantineStore(); const q = makeQuarantineSink(store);
    for (const id of ['evt_1', 'evt_1']) await q.record({ eventId: id, eventType: 'invoice.paid', reason: 'unproven_binding', subscriptionId: 'sub_A' });
    await q.record({ eventId: 'bad|a', subscriptionId: 'b|secret', eventType: 'invoice.paid', reason: 'unproven_binding' });
    const rows = await store.list(); expect(rows).toHaveLength(2); expect(rows.find(r => r.event_id === 'evt_1')!.retry_count).toBe(2);
    expect(JSON.stringify(rows)).not.toMatch(/bad\|a|secret/);
  });
  it('reads are owner-only: other roles, wrong org, no actor and unset owner org are denied', async () => {
    const store = memoryQuarantineStore(); await makeQuarantineSink(store).record({ eventId: 'evt_1', eventType: 'invoice.paid', reason: 'unproven_binding' });
    expect(await listQuarantine(store, { role: 'owner', org: 'org_me' }, 'org_me')).toHaveLength(1);
    for (const [a, o] of [[{ role: 'member', org: 'org_me' }, 'org_me'], [{ role: 'owner', org: 'org_other' }, 'org_me'], [null, 'org_me'], [{ role: 'owner', org: null }, ''], [{ role: 'owner', org: 'org_me' }, '']] as const) {
      await expect(listQuarantine(store, a as any, o)).rejects.toBeInstanceOf(ForbiddenError);
    }
  });
});
