// Shared subscription-binding HOLD (all non-checkout paths). In-memory fakes only; NO live Stripe/Clerk call.
// Every adverse case asserts: webhook-level failure (500 semantics → Stripe retry), zero Clerk writes/creates,
// zero Stripe writes (no mapping stamp, no pause, no update), zero emits, no promotion, no email lookup,
// and a previously granted entitlement left exactly as it was.
import { describe, it, expect } from 'vitest';
import { handleStripeEvent } from '../lib/provisioning';
import { makeWorld, ev, PRICE, clerkEntitlement } from './_entitlement-harness';

type W = ReturnType<typeof makeWorld>;
const deliver = (w: W, e: any) => handleStripeEvent(w.stripe as any, w.clerk as any, e, { emit: w.emit, alert: w.alert });

// user_1 = legitimately checkout-bound Pro customer (cus_1). user_other = a Clerk user that Stripe metadata
// wrongly/maliciously names; it is NOT bound to cus_1 (the observed 2/2 conflict shape).
function world() {
  const w = makeWorld();
  w.users.get('user_1').publicMetadata = { tier: 'pro', billing_status: 'active', stripe_customer_id: 'cus_1', stripe_subscription_id: 'sub_A', stripe_subscription_status: 'active' };
  w.users.set('user_other', { id: 'user_other', email: 'o@x.com', publicMetadata: {} });
  return w;
}
const before = (w: W) => JSON.stringify([...w.users.entries()]);
function spyCalls(w: W) {
  const calls: string[] = [];
  const u = w.clerk.users;
  for (const k of ['getUserList', 'createUser'] as const) { const o = u[k]; u[k] = async (...a: any[]) => { calls.push(`clerk.${k}`); return o(...a); }; }
  const c = w.stripe.customers; const oc = c.retrieve; c.retrieve = async (...a: any[]) => { calls.push('customers.retrieve'); return oc(...a); };
  return calls;
}
async function expectHold(w: W, e: any, snapshot: string, reason?: string) {
  const calls = spyCalls(w);
  await expect(deliver(w, e)).rejects.toThrow(/binding requires reconciliation/);
  expect(w.clerkWrites()).toBe(0);
  expect(w.stripeUpdates).toEqual([]);
  expect(w.emits).toEqual([]);
  expect(calls.filter(c => c.startsWith('clerk.'))).toEqual([]);         // no email lookup / user creation
  expect(before(w)).toBe(snapshot);                                      // existing entitlement untouched
  const hold = w.alerts.find(a => a.kind === 'subscription_binding_hold');
  expect(hold).toBeTruthy();
  if (reason) expect(hold!.detail.reason).toBe(reason);
  expect(JSON.stringify(w.alerts)).not.toMatch(/@x\.com|user_other|user_1/); // alert carries ids of Stripe objects only, no PII
}

const conflicting = (w: W, status = 'active') => { w.setSub('sub_C', { status, price: PRICE.pro, metadata: { clerk_user_id: 'user_other' } }); return w.sub('sub_C'); };

describe('shared binding hold — observed conflict (sub metadata names an unbound user)', () => {
  const paths: [string, (w: W) => any][] = [
    ['customer.subscription.updated', w => ev('customer.subscription.updated', conflicting(w), 10)],
    ['customer.subscription.created', w => ev('customer.subscription.created', conflicting(w), 10)],
    ['customer.subscription.deleted (revocation)', w => ev('customer.subscription.deleted', { ...conflicting(w), status: 'canceled' }, 10)],
    ['customer.subscription.trial_will_end (pause/emit)', w => ev('customer.subscription.trial_will_end', conflicting(w, 'trialing'), 10)],
    ['invoice.paid', w => { conflicting(w); return ev('invoice.paid', { id: 'in_1', subscription: 'sub_C', amount_paid: 14900, customer: 'cus_1', customer_email: 'o@x.com' }, 10); }],
    ['invoice.payment_succeeded (new shape)', w => { conflicting(w); return ev('invoice.payment_succeeded', { id: 'in_1', amount_paid: 14900, customer: 'cus_1', parent: { subscription_details: { subscription: 'sub_C' } } }, 10); }],
    ['invoice.payment_failed', w => { conflicting(w); return ev('invoice.payment_failed', { id: 'in_2', subscription: 'sub_C', customer: 'cus_1', attempt_count: 1 }, 10); }],
  ];
  for (const [name, mk] of paths) {
    it(`${name} → HOLD, no effect`, async () => {
      const w = world(); const e = mk(w); const snap = before(w);
      await expectHold(w, e, snap, 'unproven_binding');
    });
  }
  it('owner bound to a DIFFERENT customer is also held', async () => {
    const w = world(); w.users.get('user_other').publicMetadata = { stripe_customer_id: 'cus_zzz', tier: 'team', billing_status: 'active' };
    const e = ev('customer.subscription.updated', conflicting(w), 10); await expectHold(w, e, before(w), 'unproven_binding');
  });
  it('a held conflict never disturbs the legitimately bound user (paid entitlement preserved)', async () => {
    const w = world(); const e = ev('customer.subscription.updated', conflicting(w), 10); await expectHold(w, e, before(w));
    expect(clerkEntitlement(w, 'user_1')).toMatchObject({ tier: 'pro', billing: 'active', subId: 'sub_A' });
  });
});

describe('shared binding hold — snapshot / fresh-read disagreement (controller probes)', () => {
  it('event owner user_1, fresh Stripe owner user_other → HOLD (previously provisioned the fresh owner)', async () => {
    const w = world(); w.setSub('sub_A', { status: 'active', price: PRICE.pro });
    const e = ev('customer.subscription.updated', w.sub('sub_A'), 10);
    w.subs.get('sub_A').metadata = { clerk_user_id: 'user_other' };
    await expectHold(w, e, before(w), 'metadata_identity_conflict');
  });
  it('wrong subscription id on the fresh read → HOLD (no fallback to the event snapshot)', async () => {
    const w = world(); w.setSub('sub_A', { status: 'active', price: PRICE.pro });
    const e = ev('customer.subscription.updated', w.sub('sub_A'), 10); w.lagRetrieve('sub_A', { id: 'sub_other' });
    await expectHold(w, e, before(w), 'fresh_read_mismatch');
  });
  it('fresh identity absent while the event names an owner → HOLD (no inheritance from the event)', async () => {
    const w = world(); w.setSub('sub_A', { status: 'active', price: PRICE.pro });
    const e = ev('customer.subscription.updated', w.sub('sub_A'), 10); w.subs.get('sub_A').metadata = {};
    await expectHold(w, e, before(w), 'fresh_identity_absent');
  });
  it('fresh customer differs from the event customer → HOLD', async () => {
    const w = world(); w.setSub('sub_A', { status: 'active', price: PRICE.pro });
    const e = ev('customer.subscription.updated', w.sub('sub_A'), 10); w.lagRetrieve('sub_A', { customer: 'cus_other' });
    await expectHold(w, e, before(w), 'customer_mismatch');
  });
  it('no identity anywhere → HOLD, and NO email fallback (no getUserList/createUser/customer lookup)', async () => {
    const w = world(); w.setSub('sub_A', { status: 'active', price: PRICE.pro }); w.subs.get('sub_A').metadata = {};
    await expectHold(w, ev('customer.subscription.created', w.sub('sub_A'), 10), before(w), 'identity_missing_or_malformed');
  });
  it('malformed owner id → HOLD', async () => {
    const w = world(); w.setSub('sub_A', { status: 'active', price: PRICE.pro, metadata: { clerk_user_id: 'not-a-clerk-id' } });
    await expectHold(w, ev('customer.subscription.created', w.sub('sub_A'), 10), before(w), 'identity_missing_or_malformed');
  });
  it('Clerk read failure → HOLD (never treated as "no binding, proceed")', async () => {
    const w = world(); w.setSub('sub_A', { status: 'active', price: PRICE.pro });
    const e = ev('customer.subscription.updated', w.sub('sub_A'), 10);
    w.clerk.users.getUser = async () => { throw new Error('clerk unavailable'); };
    await expectHold(w, e, before(w), 'clerk_read_failed');
  });
  it('Clerk client without getUser → HOLD', async () => {
    const w = world(); w.setSub('sub_A', { status: 'active', price: PRICE.pro });
    const e = ev('customer.subscription.updated', w.sub('sub_A'), 10); delete w.clerk.users.getUser;
    await expectHold(w, e, before(w), 'clerk_read_unavailable');
  });
});

describe('shared binding hold — alternate-subscription promotion', () => {
  it('bound sub ends; an alternate on ANOTHER customer that merely carries the owner metadata is NOT promoted', async () => {
    const w = world();
    w.setSub('sub_A', { status: 'active', price: PRICE.pro });
    w.setSub('sub_ALT', { status: 'active', price: PRICE.team, customer: 'cus_stranger', metadata: { clerk_user_id: 'user_1' } });
    w.setSub('sub_A', { status: 'canceled' });
    await deliver(w, ev('customer.subscription.deleted', w.sub('sub_A'), 20));
    expect(w.alerts.find(a => a.kind === 'duplicate_subscription_promoted')).toBeUndefined();
    expect(clerkEntitlement(w, 'user_1').subId).not.toBe('sub_ALT');
    expect(clerkEntitlement(w, 'user_1').tier).toBe('cancelled');
  });
  it('an alternate on the SAME verified customer is still promoted (existing behavior kept)', async () => {
    const w = world();
    w.setSub('sub_A', { status: 'active', price: PRICE.pro });
    w.setSub('sub_ALT', { status: 'active', price: PRICE.team, metadata: { clerk_user_id: 'user_1' } });
    w.setSub('sub_A', { status: 'canceled' });
    await deliver(w, ev('customer.subscription.deleted', w.sub('sub_A'), 20));
    expect(clerkEntitlement(w, 'user_1')).toMatchObject({ tier: 'team', subId: 'sub_ALT' });
  });
  it('an alternate on the same customer but naming a DIFFERENT owner is not promoted', async () => {
    const w = world();
    w.setSub('sub_A', { status: 'active', price: PRICE.pro });
    w.setSub('sub_ALT', { status: 'active', price: PRICE.team, metadata: { clerk_user_id: 'user_other' } });
    w.setSub('sub_A', { status: 'canceled' });
    await deliver(w, ev('customer.subscription.deleted', w.sub('sub_A'), 20));
    expect(clerkEntitlement(w, 'user_1').subId).not.toBe('sub_ALT');
  });
});

describe('shared binding hold — positive controls (verified binding behaves as before)', () => {
  it('bound owner, consistent fresh read → applies', async () => {
    const w = world(); w.setSub('sub_A', { status: 'active', price: PRICE.team });
    await deliver(w, ev('customer.subscription.updated', w.sub('sub_A'), 10));
    expect(clerkEntitlement(w, 'user_1')).toMatchObject({ tier: 'team', billing: 'active', subId: 'sub_A' });
  });
  it('bound owner, invoice.paid → applies', async () => {
    const w = world(); w.setSub('sub_A', { status: 'active', price: PRICE.pro });
    await deliver(w, ev('invoice.paid', { id: 'in_9', subscription: 'sub_A', amount_paid: 14900, customer: 'cus_1' }, 10));
    expect(w.clerkWrites()).toBe(1);
  });
  it('unknown-status / unknown-price events stay effect-free without needing a binding', async () => {
    const w = world(); w.setSub('sub_A', { status: 'incomplete', price: PRICE.pro });
    await deliver(w, ev('customer.subscription.created', w.sub('sub_A'), 10));
    expect(w.clerkWrites()).toBe(0);
  });
});

// ── Invoice boundary (ChatGPT review of 5426cac4): the invoice's own subscription ref and customer must agree
// with the retrieved subscription BEFORE reconcile/conversion; the returned id is never the event identity.
describe('shared binding hold — invoice boundary', () => {
  function two() {
    const w = world();
    w.setSub('sub_A', { status: 'active', price: PRICE.pro });                       // the invoice's subscription (cus_1, user_1)
    w.setSub('sub_B', { status: 'active', price: PRICE.team, customer: 'cus_B', metadata: { clerk_user_id: 'user_1' } });
    w.users.get('user_1').publicMetadata.stripe_customer_id = 'cus_1';
    w.users.set('user_B', { id: 'user_B', email: 'b@x.com', publicMetadata: { stripe_customer_id: 'cus_B' } });
    w.subs.get('sub_B').metadata = { clerk_user_id: 'user_B' };
    return w;
  }
  const inv = (o: any = {}) => ({ id: 'in_1', amount_paid: 14900, customer: 'cus_1', subscription: 'sub_A', ...o });
  for (const t of ['invoice.paid', 'invoice.payment_succeeded'] as const) {
    it(`${t}: provider returns another subscription (sub_B/cus_B) for the invoice's sub_A → HOLD, no reconcile B, no conversion`, async () => {
      const w = two(); w.stripe.subscriptions.retrieve = async () => JSON.parse(JSON.stringify(w.subs.get('sub_B')));
      await expectHold(w, ev(t, inv(), 10), before(w), 'invoice_retrieved_subscription_mismatch');
    });
    it(`${t}: invoice customer differs from the (consistent) retrieved subscription customer → HOLD`, async () => {
      const w = two(); await expectHold(w, ev(t, inv({ subscription: 'sub_B', customer: 'cus_1' }), 10), before(w), 'invoice_customer_mismatch');
    });
    it(`${t}: invoice customer missing → HOLD`, async () => {
      const w = two(); await expectHold(w, ev(t, inv({ customer: undefined }), 10), before(w), 'invoice_customer_mismatch');
    });
    it(`${t}: conflicting legacy and new parent subscription refs → HOLD`, async () => {
      const w = two(); await expectHold(w, ev(t, inv({ parent: { subscription_details: { subscription: 'sub_B' } } }), 10), before(w), 'invoice_subscription_ref_conflict');
    });
  }
  it('invoice.payment_failed: provider returns sub_B for sub_A → HOLD (no reconcile B)', async () => {
    const w = two(); w.stripe.subscriptions.retrieve = async () => JSON.parse(JSON.stringify(w.subs.get('sub_B')));
    await expectHold(w, ev('invoice.payment_failed', { id: 'in_2', subscription: 'sub_A', customer: 'cus_1' }, 10), before(w), 'invoice_retrieved_subscription_mismatch');
  });
  it('invoice.payment_failed: customer mismatch and conflicting refs → HOLD', async () => {
    const w = two(); await expectHold(w, ev('invoice.payment_failed', { id: 'in_2', subscription: 'sub_B', customer: 'cus_1' }, 10), before(w), 'invoice_customer_mismatch');
    const w2 = two(); await expectHold(w2, ev('invoice.payment_failed', { id: 'in_2', subscription: 'sub_A', customer: 'cus_1', parent: { subscription_details: { subscription: 'sub_B' } } }, 10), before(w2), 'invoice_subscription_ref_conflict');
  });
  it('positive: current (parent) and legacy shapes both apply, and agreeing dual refs are accepted', async () => {
    for (const o of [{ subscription: undefined, parent: { subscription_details: { subscription: 'sub_A' } } }, {}, { parent: { subscription_details: { subscription: 'sub_A' } } }]) {
      const w = two(); await deliver(w, ev('invoice.paid', inv(o), 10)); expect(w.clerkWrites()).toBe(1);
    }
  });
  it('alternate-subscription lookup failure does not fall through to revocation (throws, entitlement kept)', async () => {
    const w = world(); w.setSub('sub_A', { status: 'active', price: PRICE.pro }); w.setSub('sub_A', { status: 'canceled' });
    const e = ev('customer.subscription.deleted', w.sub('sub_A'), 20);
    w.stripe.subscriptions.list = async () => { throw new Error('stripe list unavailable'); };
    const snap = before(w);
    await expect(deliver(w, e)).rejects.toThrow(/list unavailable/);
    expect(before(w)).toBe(snap); expect(w.clerkWrites()).toBe(0);
  });
});

// ── Stale trial_will_end (ChatGPT review of 47a29290): only a subscription still `trialing` per the FRESH read may be
// paused or emit trial_* events.
describe('trial_will_end only acts on a still-trialing subscription', () => {
  const trialEv = (w: W, s: string, extra: any = {}) => {
    w.setSub('sub_T', { status: s, price: PRICE.pro });
    const e = ev('customer.subscription.trial_will_end', { ...w.sub('sub_T'), status: 'trialing', ...extra }, 10); // stale event says trialing
    return e;
  };
  for (const status of ['active', 'canceled', 'past_due', 'unpaid', 'incomplete_expired', 'paused', 'mystery_status']) {
    it(`fresh status ${status} with incomplete onboarding → no pause, no emit, no write`, async () => {
      const w = world(); const e = trialEv(w, status); const snap = before(w);
      await deliver(w, e);
      expect(w.stripeUpdates).toEqual([]); expect(w.emits).toEqual([]); expect(w.clerkWrites()).toBe(0); expect(before(w)).toBe(snap);
    });
  }
  it('fresh status active with COMPLETE onboarding → no false trial_product_ready', async () => {
    const w = world(); Object.assign(w.users.get('user_1').publicMetadata, { selected_counties: ['marion'], selected_trades: ['roofing'], delivery_email: 'x@co.com' });
    await deliver(w, trialEv(w, 'active')); expect(w.emits).toEqual([]); expect(w.stripeUpdates).toEqual([]);
  });
  it('control: genuinely trialing + incomplete onboarding still pauses and emits the interlock', async () => {
    const w = world(); await deliver(w, trialEv(w, 'trialing'));
    expect(w.stripeUpdates.some(u => u.params?.pause_collection)).toBe(true);
    expect(w.emits.map(x => x.name)).toContain('billing_interlock_triggered');
  });
  it('control: genuinely trialing + complete onboarding emits trial_product_ready, no pause', async () => {
    const w = world(); Object.assign(w.users.get('user_1').publicMetadata, { selected_counties: ['marion'], selected_trades: ['roofing'], delivery_email: 'x@co.com' });
    await deliver(w, trialEv(w, 'trialing')); expect(w.emits.map(x => x.name)).toEqual(['trial_product_ready']); expect(w.stripeUpdates).toEqual([]);
  });
  it('control: already paused trial is a strict no-op', async () => {
    const w = world(); w.setSub('sub_T', { status: 'trialing', price: PRICE.pro, pause_collection: { behavior: 'void' } });
    await deliver(w, ev('customer.subscription.trial_will_end', w.sub('sub_T'), 10)); expect(w.stripeUpdates).toEqual([]); expect(w.emits).toEqual([]);
  });
});
