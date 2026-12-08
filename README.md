# InstaSupply Marketplace (Local Multi-Merchant App)

Mobile marketplace app connecting customers with local shops (Grocery, Pharmacy, Pet Supplies) and delivery drivers in Indiranagar, Bengaluru. Built with **React Native (Expo TypeScript)**, **Supabase** (Postgres 17, Auth, RLS, Storage, Vault, `pg_cron`, `pg_net`, Edge Functions), and **Razorpay Test Mode** (`react-native-webview` in INR).

---

## Architecture, Decisions & Proof

- **Design Decisions & Tradeoffs**: [`docs/decisions.md`](docs/decisions.md)
- **Live Invariant & RLS Proof**: [`docs/proof.md`](docs/proof.md)

---

## Repository Layout

- `app/` — Expo React Native TypeScript mobile client (Customer, Shop, Driver role shells + Razorpay Standard Checkout WebView bridge).
- `supabase/migrations/` — Schema, RLS policies, atomic locking RPCs, timeout worker, and function privilege hardening (`202612070001`–`202612070006`).
- `supabase/seed.sql` — 2 customers, 3 shops, 15 catalog items (including fractional 5% fee and low/zero-stock edge cases), and 2 drivers.
- `supabase/functions/` — `create-razorpay-order`, `verify-razorpay-payment`, `razorpay-webhook`, and `process-refund-outbox`.
- `tests/verify_invariants.mjs` — Automated RLS, concurrency, failure-mode, and ledger invariant test suite.

---

## Live Environment & Verified Checks (`jgywzoqrynyalaicfuov`, `ap-south-1`)

- **Database & Schema**: Migrations `202612070001`–`202612070006` and `supabase/seed.sql` applied on `https://jgywzoqrynyalaicfuov.supabase.co`.
- **Edge Functions (`ACTIVE`)**: `create-razorpay-order` (`verify_jwt: true`), `verify-razorpay-payment` (`verify_jwt: true`), `razorpay-webhook` (`verify_jwt: false`), and `process-refund-outbox` (`verify_jwt: false`) are deployed with Test Mode Razorpay credentials and `INTERNAL_CRON_SECRET`.
- **Razorpay Test Mode & Webhooks**: Standard Checkout WebView + server-side payment verification and 4-event webhook (`payment.captured`, `payment.failed`, `refund.processed`, `refund.failed`) configured at `https://jgywzoqrynyalaicfuov.supabase.co/functions/v1/razorpay-webhook` and verified end-to-end (including partial/full refunds).
- **Scheduled Background Workers**: `pg_cron` (`1.6.4`), `pg_net` (`0.20.4`), and `supabase_vault` (`0.3.2`) are enabled with `INTERNAL_CRON_SECRET` stored in Vault; `instasupply-due-timeouts` and `instasupply-process-refund-outbox` run every minute (`* * * * *`), returning HTTP `200`.
- **Security Verification**:
  - Unauthenticated, invalid-signature, or invalid-`x-cron-secret` POST calls to all 4 Edge Functions return `HTTP 401`.
  - Postgres RLS enforces tenant/role isolation across customers, shops, and drivers, and all 9 internal/payment/reconciliation `SECURITY DEFINER` RPCs restrict execution strictly to `service_role`.
  - `app/.env` and the built Android release bundle (`assets/index.android.bundle` in `app-release.apk`, 66M) contain only public client keys (`EXPO_PUBLIC_SUPABASE_URL`, `EXPO_PUBLIC_SUPABASE_ANON_KEY`, `EXPO_PUBLIC_RAZORPAY_KEY_ID`) and zero server secrets.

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

All 7 accounts are also available as one-tap quick sign-in buttons on the mobile login screen.

---

## Evaluator Setup & Local Build Guide

### 1. Mobile App Typecheck & Android APK Build

`app/.env` is gitignored. To build locally against Supabase + Razorpay Test Mode, copy `app/.env.example` (or `.env.example`) to `app/.env` with `EXPO_PUBLIC_SUPABASE_URL`, `EXPO_PUBLIC_SUPABASE_ANON_KEY`, and `EXPO_PUBLIC_RAZORPAY_KEY_ID`:

```bash
cd app
npm install
npm run typecheck
cd android
./gradlew assembleRelease --no-daemon
```

Output APK path: `app/android/app/build/outputs/apk/release/app-release.apk`.

### 2. Reproducing Invariant Tests (`tests/verify_invariants.mjs`)

Create a gitignored root `.env` containing `SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY`, then run:

```bash
node tests/verify_invariants.mjs
```

### 3. Replicating Backend & Cron Setup on a Fresh Supabase Project

```bash
npx supabase link --project-ref <YOUR_PROJECT_REF>
npx supabase db push
npx supabase secrets set \
  RAZORPAY_KEY_ID="rzp_test_..." \
  RAZORPAY_KEY_SECRET="..." \
  RAZORPAY_WEBHOOK_SECRET="..." \
  INTERNAL_CRON_SECRET="<RANDOM_HEX>"
npx supabase functions deploy
```

Then enable `pg_cron` and `pg_net`, add `INTERNAL_CRON_SECRET` via `vault.create_secret(...)`, and schedule `process-refund-outbox` via `net.http_post` passing `x-cron-secret`.

---

## What Is Not Finished

1. **Razorpay Live Mode & Merchant KYC**: Checkout and webhooks are verified in Razorpay Test Mode (`rzp_test_*`). Switching to real-money settlements requires completing Razorpay KYC, issuing `rzp_live_*` credentials, and updating Edge Function secrets plus `EXPO_PUBLIC_RAZORPAY_KEY_ID`.
2. **Play Store Release Keystore Signing**: Local `./gradlew assembleRelease` builds currently sign with the Android debug keystore (`signingConfigs.debug`) for test distribution. Production store publishing requires a dedicated release upload keystore and Play App Signing.
3. **Supabase Auth Leaked Password Protection**: Enabling HaveIBeenPwned password checks (`auth_leaked_password_protection` security advisor notice) requires the Supabase Auth configuration available on paid tiers.
4. **Ops Admin Web Console for Manual Dispute Reviews**: Disputes flagged `under_review` (customers with `>= 1` strike, `>= 2` approvals in 30 days, or repeat full-order claims) are resolved via the `service_role`-only `public.resolve_order_dispute(...)` RPC rather than a separate web dashboard UI.
