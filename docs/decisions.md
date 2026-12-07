# Architecture & Product Decisions — InstaSupply Marketplace

*Version 1 (committed prior to any code; updated throughout implementation).*

---

## 1. Money, Checkout & Payment Lifecycle

- **Payment Provider & Checkout Bridge**: Use Razorpay (Test Mode) in INR (integer paise) via `react-native-webview` Standard Checkout, with auto-capture (`payment_capture: 1`) and immediate server-driven partial/full refunds.
  - *Considered*: Native `react-native-razorpay` SDK and delayed manual capture (`authorize` -> `capture`).
  - *Why*: WebView avoids native SDK/Gradle conflicts across builds while keeping all payment activation server-authoritative via signed `payment.captured` webhooks and direct Razorpay API checks. Immediate capture plus idempotent partial refunds avoids UPI/authorization hold expiries during multi-shop delays.
- **Pricing, Delivery Fee & Checkout Revalidation**: Item prices are tax-inclusive; checkout adds one flat ₹50 delivery fee (5000 paise) and zero discounts/tips/minimums. Checkout re-reads live Postgres `price`, `stock_qty`, and `is_open` against client `seen_unit_price` (`HTTP 409` on mismatch) and snapshots `unit_price_at_checkout`.
  - *Considered*: Per-shop taxes, dynamic fees, and cart-level inventory locks.
  - *Why*: Eliminates tax-proration drift on partial refunds, prevents cart hoarding (`stock_qty` only holds for 15 minutes once `pending_payment` starts), and guarantees no silent price hikes.
- **Payment Failures & Transactional Refund Outbox**: Failed or 15-minute expired checkouts move to `payment_failed` and release stock (cart stays intact; late captures trigger automatic 100% refunds). Refunds write an immutable ledger row (`pending`) and `refund_outbox` job inside the same DB transaction, retried with deterministic idempotency keys via `pg_cron` backoff.
  - *Considered*: Direct synchronous-only Razorpay refund calls inside request handlers.
  - *Why*: Ensures temporary provider errors or 429/5xx responses never lose a customer refund or break ledger balance.

---

## 2. Order Lifecycle, Multi-Shop Fulfillment & Driver Flow

- **Shop Review & Monotonic Quantities**: Shops have a 5-minute acceptance SLA (`pending_shop` -> auto-`rejected` `shop_timeout` on expiry) and a 20-minute prep target (`Delayed` flag only, no auto-cancel). Quantities only move downward (`0 <= delivered_qty <= handed_over_qty <= packed_qty <= accepted_qty <= ordered_qty`) with zero substitutions; dropping to `0` total units rejects the slice.
  - *Considered*: Allowing upward edits/substitutions or auto-cancelling slow prep.
  - *Why*: Prevents surprise charges and pharmacy substitution risks, and avoids wasting food/goods already in preparation.
- **Pull-Based Driver Dispatch & Two-Party Handoff**: Jobs enter the driver feed only after all shops respond (`0` in `pending_shop`, `>= 1` accepted). Claiming uses `SELECT ... FOR UPDATE` plus a partial unique index (max 1 active order per driver). Stop order is flexible. Handoff requires the shop's version-locked (`manifest_version`) 4-digit pickup PIN.
  - *Considered*: Pre-assigning drivers before shop replies or trusting single-party pickup taps.
  - *Why*: Prevents wasted trips when shops reject, prevents double-claims under races, and guarantees exact mutual agreement on handed-over counts.
- **Shop Unavailability & Handoff Disputes**: After 10 minutes waiting at arrival, a driver may submit `shop_unavailable_at_pickup` (cancels slice, ₹0 owed, sets `shop.is_open = false`). On count mismatch, the driver withholds PIN (`Flag Mismatch`); unresolvable deadlocks use `Abort Pickup: Handoff Dispute` (`cancelled`, ₹0 owed, partial refund—or full refund if zero items survive).

---

## 3. Delivery, Failures, Disputes & Ledger Invariants

- **Strict Zero-Exception Delivered-Only Billing & Shop Custody Boundary**: At `handed_over`, the backend locks `gross_handed_over`, 5% `platform_fee`, and 95% `shop_net_owed` (0% delivery fee to shops). Custody transfers at PIN handoff, so shop ledger credits are never clawed back. Customers never pay for undelivered items: door reductions, mid-route failure, or verified customer-fault non-delivery (`10-min` wait for `customer_unreachable`/`invalid_address` or `customer_refused`) all refund undelivered value (`₹0` net paid if `total_delivered_qty = 0`) and record `platform_loss`. Customer-fault non-delivery adds `abuse_strike` (`>= 1` disables dispute auto-approval; `>= 3` blocks checkout with `HTTP 403`).
  - *Considered*: Forfeiting customer payment on customer-fault non-delivery or clawing back shop payouts on transit loss.
  - *Why*: Enforces *"Nobody pays for something they do not receive"* and *"each shop is owed what it handed over"* without exception, balanced by `customer_net_paid + platform_loss = sum(shop_net_owed) + sum(platform_fee) + driver_fee`.
- **Cancellations, Reassignments & Mid-Route Failure**: Customer self-cancel is allowed only while `awaiting_shops` (blocked once `preparing`, except a 15-minute `no_driver` escape hatch; 30-minute hard dispatch timeout). Pre-pickup driver failure re-queues (max 2 reassignments, 45-min cap, rotates pickup PINs); post-handoff failure terminates to `delivery_failed` with full refund and `platform_loss`.
  - *Considered*: Street-level mid-route driver reassignment after items are already collected.
  - *Why*: Street handoffs break pharmacy/grocery chain of custody.
- **Post-Delivery Disputes**: One consolidated claim in `order_disputes` within 2 hours of `delivered_at` (private Storage photos mandatory for `damaged`/`wrong_item`), auto-approved only for clean accounts (`< 2` disputes in 30 days, `0` strikes, non-repeat full claim) else `under_review`.

---

## 4. Isolation & Concurrency

- **RLS-First Role Isolation**: Clients never write directly to order/ledger tables. RLS hides `pending_payment`/`payment_failed` orders, cross-shop slices, driver/delivery PINs, customer PII before `out_for_delivery`, and all PII/PINs after terminal states.
- **Explicit RPC Execution Privileges**: All 28 `SECURITY DEFINER` RPCs revoke default `PUBLIC`/`anon` grants and set immutable `search_path = ''`; internal checkout, Razorpay capture, timeout/outbox workers, dispute resolution, and ledger verification RPCs restrict execution strictly to `service_role`.
- **Canonical Lock Order**: All mutating RPCs lock rows in fixed order (`orders` -> `sub_orders` -> `order_items` -> `catalog_items` by `id`) with `request_id` idempotency and `HTTP 409` conflict responses.
