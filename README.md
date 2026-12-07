# InstaSupply Marketplace (Local Multi-Merchant App)

Mobile marketplace app connecting customers with local shops (Grocery, Pharmacy, Pet Supplies) and delivery drivers in Indiranagar, Bengaluru. Built with **React Native (Expo TypeScript)**, **Supabase** (Postgres 17, Auth, RLS, Storage, Edge Functions), and **Razorpay Test Mode** (`react-native-webview` in INR).

---

## Repository Layout

- `app/` — Expo React Native TypeScript mobile client (Customer, Shop, Driver views + Razorpay WebView bridge).
- `supabase/migrations/` — Incremental schema, RLS policies, atomic locking RPCs, timeout worker, and privilege hardening (`202612070001`–`202612070006`).
- `supabase/seed.sql` — 2 customers, 3 shops, 15 catalog items (fractional 5% fee items & low/zero-stock edge cases), and 2 drivers.
- `supabase/functions/` — `create-razorpay-order`, `verify-razorpay-payment`, `razorpay-webhook`, and `process-refund-outbox`.
- `tests/verify_invariants.mjs` — Automated RLS, concurrency, failure-mode, and ledger invariant test suite.
- `docs/decisions.md` — Locked product and architecture decisions (with alternatives and reasoning).
- `docs/proof.md` — Observed verification results for all 4 core marketplace invariants.

---

## Seeded Test Accounts (Password for all: `Test@1234`)

| Role | Email | Notes |
|---|---|---|
| Customer 1 | `customer1@localmarket.test` | Aarav Mehta — HAL 2nd Stage, Indiranagar |
| Customer 2 | `customer2@localmarket.test` | Priya Nair — Defence Colony, Indiranagar |
| Shop (Grocery) | `shop.grocery@localmarket.test` | FreshBasket Groceries |
| Shop (Pharmacy) | `shop.pharmacy@localmarket.test` | CarePlus Pharmacy |
| Shop (Pet) | `shop.pet@localmarket.test` | Paws & Whiskers Pet Store |
| Driver 1 | `driver1@localmarket.test` | Vikram Rao |
| Driver 2 | `driver2@localmarket.test` | Suresh Gowda |

---

## Setup & Deployment Steps

### 1. Live Supabase Backend (`jgywzoqrynyalaicfuov`, `ap-south-1`)

All 6 SQL migrations (`202612070001`–`202612070006`) and `supabase/seed.sql` are already applied to `https://jgywzoqrynyalaicfuov.supabase.co`.

To deploy the 4 Edge Functions and configure secrets using Supabase CLI:

```bash
npx supabase login
npx supabase link --project-ref jgywzoqrynyalaicfuov

npx supabase secrets set \
  RAZORPAY_KEY_ID="rzp_test_..." \
  RAZORPAY_KEY_SECRET="..." \
  RAZORPAY_WEBHOOK_SECRET="..." \
  INTERNAL_CRON_SECRET="$(openssl rand -hex 24)"

npx supabase functions deploy
```

Then configure a Razorpay **Test Mode Webhook** pointing to:
- **URL**: `https://jgywzoqrynyalaicfuov.supabase.co/functions/v1/razorpay-webhook`
- **Events**: `payment.captured`, `payment.failed`, `refund.processed`, `refund.failed`

### 2. Mobile Environment (`app/.env`) & Android Release APK

`app/.env` is already created locally (gitignored) with the live Supabase URL and anon key. Before building an APK for live Razorpay Test Mode payments, set your real `EXPO_PUBLIC_RAZORPAY_KEY_ID` in `app/.env` and rebuild:

```bash
cd app
npm install
npm run typecheck
cd android
./gradlew assembleRelease
```

The release APK is generated at `app/android/app/build/outputs/apk/release/app-release.apk` (66M built locally).

### 3. Running Verification Suite

Create a gitignored root `.env` with `SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY`, then run:

```bash
node tests/verify_invariants.mjs
```

---

## What Is Not Finished

1. **Edge Functions Not Deployed to Cloud Yet**: The 4 Edge Functions in `supabase/functions/` (`create-razorpay-order`, `verify-razorpay-payment`, `razorpay-webhook`, `process-refund-outbox`) are implemented and verified syntactically, but are not yet deployed to Supabase project `jgywzoqrynyalaicfuov` (`list_edge_functions` is currently empty). Deploy them via `npx supabase functions deploy` as shown above.
2. **Razorpay Test-Mode Credentials & Live Checkout Verification**: `app/.env` currently uses placeholder `rzp_test_REPLACE_WITH_YOUR_KEY`, and Supabase Edge Function secrets (`RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET`, `INTERNAL_CRON_SECRET`) are not set yet. Because of items 1 & 2, live Razorpay WebView checkout, signature verification, and real refund API retries have not been exercised end-to-end against Razorpay Test Mode yet.
3. **External HTTP Scheduler for Refund Outbox & Expiry Sweep**: Pure-SQL timeout sweeps (`process_due_timeouts()`) are supported directly by `pg_cron`, whereas scheduled HTTP invocation of `process-refund-outbox` (to check Razorpay API before 15-minute checkout expiry and flush retries with exponential backoff) still needs a `pg_cron` + `pg_net` cron job using `INTERNAL_CRON_SECRET`.
4. **Supabase Auth Hardening Toggle**: Enable **Leaked Password Protection** (HaveIBeenPwned check) in the Supabase Dashboard Auth settings (`auth_leaked_password_protection` advisor warning).
