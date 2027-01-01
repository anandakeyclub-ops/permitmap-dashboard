import { NextRequest, NextResponse } from 'next/server';
import Stripe from 'stripe';
import { auth, clerkClient } from '@clerk/nextjs/server';
import { handleCheckout } from '../../../lib/checkout-session';
import { isPlan, pickMetadata, readIntent } from '../../../lib/checkout-intent';
import { reelFunnelProperties } from '../../../lib/funnel-events';

// Server-side subscription checkout. Requires an authenticated Clerk user and binds the
// Clerk user id into the Checkout Session so provisioning can never lose the identity.
// No anonymous buy.stripe.com Payment Links for subscriptions.

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY!, { apiVersion: '2023-10-16' });
const APP_URL = process.env.NEXT_PUBLIC_APP_URL || 'https://app.permitmap.org';
const API_BASE = process.env.NEXT_PUBLIC_API_URL || 'https://permitmap-api.onrender.com';

// Server-side observability at the authoritative Clerk-authenticated checkout boundary.
// Best-effort only: analytics must never change checkout behavior or latency materially.
async function emitCheckoutBoundary(event_name: string, props: Record<string, unknown>) {
  const key = process.env.ANALYTICS_INGEST_KEY;
  if (!key) { console.warn('[checkout-analytics]', event_name, 'disabled'); return; }
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<'timed_out'>(resolve => {
      timer = setTimeout(() => { controller.abort(); resolve('timed_out'); }, 500);
    });
    const delivery = await Promise.race([fetch(`${API_BASE}/analytics/event`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Analytics-Key': key },
      body: JSON.stringify({ event_name, ...props }),
      signal: controller.signal,
    }).then(async response =>
      response.status === 200 && (await response.json())?.ok === true
        ? 'accepted' : 'not_accepted'), timeout]);
    if (delivery !== 'accepted') console.warn('[checkout-analytics]', event_name, delivery);
  } catch { console.warn('[checkout-analytics]', event_name, 'transport_error'); }
  finally { if (timer !== undefined) clearTimeout(timer); }
}

export async function POST(req: NextRequest) {
  const { userId } = await auth();
  const raw = await req.json().catch(() => ({} as { plan?: string; attribution?: unknown }));
  const plan: string | undefined = typeof raw.plan === 'string' ? raw.plan : undefined;
  // Re-validate/allowlist the attribution server-side; never trust the client body shape.
  const { params: attribution } = readIntent((raw.attribution ?? {}) as Record<string, unknown> as any);
  const attributionProperties = {
    attribution: pickMetadata(attribution),
    ...reelFunnelProperties(attribution),
  };

  let email: string | null = null;
  let existingCustomer: string | undefined;
  let existingSubscriptionId: string | undefined;
  let billingStatus: string | undefined;
  if (userId) {
    const clerk = await clerkClient();
    const user = await clerk.users.getUser(userId);
    email = user.primaryEmailAddress?.emailAddress || user.emailAddresses[0]?.emailAddress || null;
    existingCustomer = (user.publicMetadata?.stripe_customer_id as string) || undefined;
    // Duplicate-subscription guard inputs: current entitlement snapshot from Clerk publicMetadata.
    existingSubscriptionId = (user.publicMetadata?.stripe_subscription_id as string) || undefined;
    billingStatus = (user.publicMetadata?.billing_status as string) || undefined;
  }

  // Definitive server-side signal: auth() has resolved a Clerk identity and the request reached
  // the checkout boundary. Reuse checkout_resume_started so reporting remains additive and the API
  // allowlist/schema do not change. Source distinguishes this authoritative server observation.
  if (userId && isPlan(plan)) {
    // Durable Clerk-success signal. This is emitted only after auth() resolves a real identity;
    // unlike the client-side signup_completed event it cannot be lost during Clerk navigation.
    await emitCheckoutBoundary('signup_authenticated', {
      user_id: userId, email, plan, source: 'checkout_api_authenticated',
      properties: attributionProperties,
    });
    await emitCheckoutBoundary('checkout_resume_started', {
      user_id: userId, email, plan, source: 'checkout_api_authenticated',
      properties: attributionProperties,
    });
  }

  // Keep the existing checkout response and provider behavior; the receipt is never
  // included in the browser response. Do not log the checkout URL or provider error text.
  const eventContext = {
    user_id: userId, email, ...(isPlan(plan) ? { plan } : {}),
    source: 'checkout_api_authenticated',
  };
  const failure = async (reason: 'stripe_create_failed' | 'server_error') => {
    // Only authenticated requests enter this server-side commercial funnel.
    if (userId) await emitCheckoutBoundary('checkout_creation_failed', {
      ...eventContext, properties: { ...attributionProperties, reason },
    });
  };
  let result: Awaited<ReturnType<typeof handleCheckout>>;
  try {
    result = await handleCheckout({
      userId, email, plan, existingCustomer, existingSubscriptionId, billingStatus,
      appUrl: APP_URL, attribution, stripe,
    });
  } catch (error) {
    await failure('stripe_create_failed');
    throw error; // preserve the existing Next error path
  }
  if (result.receipt) {
    await emitCheckoutBoundary('stripe_checkout_created', {
      ...eventContext, stripe_session_id: result.receipt.stripeSessionId,
      properties: attributionProperties,
    });
  } else if (result.status === 200 && result.body.url) {
    // A URL without the authoritative Session ID is an evidence gap, not proof of failure.
    console.warn('[checkout-analytics]', 'stripe_checkout_created', 'receipt_missing');
  } else if (result.status !== 409) {
    await failure(result.status === 200 ? 'stripe_create_failed' : 'server_error');
  }
  return NextResponse.json(result.body, { status: result.status });
}
