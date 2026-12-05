# Binding-hold quarantine receipt (OFFLINE, not installed)

**State: implemented offline + unit tested. NOT wired, NOT installed, no live writes.**

Finding: this repo has no durable webhook/event store and no owner-only role. Holds today are `console.error` (Vercel log only);
`app/api/internal/revenue-integrity` is a read-only Stripe/Clerk monitor with a bearer token, not a store; there is no database client
dependency. The only durable store near it is permitmap-api `analytics_events` (analytics ingest with a shared ingest key: wrong
semantics for idempotent status/retry state, no owner-only reads).

Behavior implemented in `lib/quarantine.ts` + `handleWebhook({ quarantine })`:
- a `BindingHoldError` yields a sanitized receipt (event id/type, fixed reason code, subscription/customer ids, first/last seen, retry count, status `open`);
- idempotent per (event id, reason); duplicate/concurrent deliveries collapse and bump `retry_count`;
- never raw payload, email, name or token; values failing the id/type shape checks are stored as null, unknown reasons as `unclassified`;
- the webhook answers 500 regardless (never a false acknowledgement); a store failure raises `quarantine_persist_failed` and is not swallowed;
- reads are owner-only (`role==='owner'` and the configured owner org), otherwise Forbidden;
- no entitlement mutation, no auto-resolve or replay, no customer-facing access.

## Approval needed before anything goes live (nothing applied)
Proposed table (owner approval for a production migration + a restricted server-side role required):
```sql
create table binding_hold_quarantine (
  key text primary key,                       -- sha256(event_id|reason) prefix, idempotency
  event_id text, event_type text, reason text not null,
  subscription_id text, customer_id text,
  first_seen timestamptz not null, last_seen timestamptz not null,
  identified boolean not null default true,
  retry_count integer not null default 1, status text not null default 'open' check (status = 'open')
);
alter table binding_hold_quarantine enable row level security;   -- no policies: service role only
-- upsert: insert ... on conflict (key) do update set last_seen = excluded.last_seen, retry_count = binding_hold_quarantine.retry_count + 1
```
Also needed: which datastore/project, the restricted writer identity, an owner-only reader (route or script), and a decision on resolution workflow
(status transitions are intentionally absent here: no auto-resolve).
