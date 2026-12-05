import { describe, it, expect, vi } from 'vitest';
import { handleWebhook } from '../lib/provisioning';
import { makeWorld, ev, PRICE } from './_entitlement-harness';

describe('checkout identity guard — no mutation on unverified binding', () => {
  const checkout = { id: 'cs_test', subscription: 'sub_A', customer: 'cus_1',
    client_reference_id: 'user_1', metadata: { clerk_user_id: 'user_1' }, customer_email: 'a@x.com' };
  const cases = [
    ['subscription user conflict', {}, { metadata: { clerk_user_id: 'user_other' } }],
    ['checkout user conflict', { metadata: { clerk_user_id: 'user_other' } }, {}],
    ['reference conflict', { client_reference_id: 'user_other' }, {}],
    ['customer conflict', { customer: 'cus_other' }, {}],
    ['retrieved subscription conflict', {}, { id: 'sub_other' }],
    ['missing subscription user', {}, { metadata: {} }],
    ['missing checkout user', { metadata: {} }, {}],
    ['missing reference', { client_reference_id: null }, {}],
  ] as const;
  async function run(patch: any, retrieved: any) {
    const w = makeWorld({ bound: false });
    w.setSub('sub_A', { status: 'trialing', price: PRICE.pro });
    w.lagRetrieve('sub_A', retrieved);
    const customerWrite = vi.spyOn(w.stripe.customers, 'update');
    const subscriptionWrite = vi.spyOn(w.stripe.subscriptions, 'update');
    const event = ev('checkout.session.completed', { ...checkout, ...patch }, 10);
    const result = await handleWebhook({ stripe: { ...w.stripe, webhooks: { constructEvent: () => event } },
      clerk: w.clerk, body: 'synthetic', sig: 'synthetic', secret: 'synthetic', emit: w.emit, alert: w.alert });
    return { w, result, customerWrite, subscriptionWrite };
  }
  for (const [name, patch, retrieved] of cases) {
    it(name, async () => {
      const { w, result, customerWrite, subscriptionWrite } = await run(patch, retrieved);
      expect(result.status).toBe(500);
      expect(w.clerkWrites()).toBe(0);
      expect(customerWrite).not.toHaveBeenCalled();
      expect(subscriptionWrite).not.toHaveBeenCalled();
      expect(w.emits).toHaveLength(0);
      expect(w.alerts.map(a => a.kind)).toContain('checkout_identity_hold');
      expect(w.users.get('user_1').publicMetadata).toEqual({});
    });
  }
  it('consistent checkout retains existing provisioning behavior', async () => {
    const { w, result } = await run({}, {});
    expect(result.status).toBe(200);
    expect(w.clerkWrites()).toBe(1);
    expect(w.emits.filter(e => e.name === 'trial_started')).toHaveLength(1);
  });
});
