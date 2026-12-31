import { SignUp } from '@clerk/nextjs';
import {
  readIntent, buildResumeUrl, buildAuthUrl, DASHBOARD_PATH,
} from '../../../lib/checkout-intent';
import { reelFunnelProperties } from '../../../lib/funnel-events';
import SignupFunnelTracker from '../../../components/analytics/SignupFunnelTracker';

// Preserves a paid-plan checkout intent through Clerk sign-up.
//
// - Paid CTA (…/sign-up?plan=team&source=…): after account creation Clerk redirects to
//   the controlled first-party resume route (/checkout/resume?plan=team…), which resumes
//   checkout — the plan and attribution are NOT dropped.
// - Generic sign-up (no valid plan): redirects to /dashboard and receives the existing
//   unpaid Preview entitlement (no paid tier assigned, no Checkout Session created).
//
// `?county=` is still attached as unsafeMetadata (promoted to publicMetadata on first
// authenticated load). The redirect target is always a relative path we build ourselves
// from allowlisted, validated fields — never a caller-supplied URL (no open redirect).
export default async function SignUpPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const sp = await searchParams;
  const { plan, params } = readIntent(sp);

  // Paid intent → FORCE the resume route (overrides any dashboard default). No plan →
  // FALLBACK to /dashboard (still honors a Clerk redirect_url deep-link if present).
  const redirectProps = plan
    ? { forceRedirectUrl: buildResumeUrl(plan, params) }
    : { fallbackRedirectUrl: DASHBOARD_PATH };
  const signInUrl = buildAuthUrl('/sign-in', plan, params);
  const county = typeof sp.county === 'string' ? sp.county : undefined;
  const source = typeof sp.source === 'string' ? sp.source : undefined;
  // The marketing trial form already collected email. Reuse that value so Clerk does not
  // make a high-intent visitor type the same address twice. Bound it before handing it to Clerk.
  const email = typeof sp.email === 'string' && sp.email.length <= 320 ? sp.email : undefined;

  return (
    <div style={{
      minHeight: '100vh',
      background: '#090d0c',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
    }}>
      {/* Observability only — renders nothing, never affects the Clerk flow. */}
      <SignupFunnelTracker plan={plan || undefined} source={source} reelContext={reelFunnelProperties(params)} />
      <SignUp
        initialValues={email ? { emailAddress: email } : undefined}
        unsafeMetadata={county ? { county } : undefined}
        signInUrl={signInUrl}
        {...redirectProps}
      />
    </div>
  );
}
