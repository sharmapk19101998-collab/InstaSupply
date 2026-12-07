# InstaSupply Proof of Invariants

Verified live against Supabase Cloud project `jgywzoqrynyalaicfuov` (`ap-south-1`, `https://jgywzoqrynyalaicfuov.supabase.co`) after applying migrations `202612070001` through `202612070006` and `supabase/seed.sql`.

Every test run verifies the fundamental ledger identity enforced by `public.verify_order_ledger_invariant(order_id)`:

```
customer_net_paid + platform_loss = sum(shop_net_owed) + sum(platform_fee) + driver_fee
```

---

## Live Verification Summary (All 4 "Must Always Be True" Rules)

### Rule 1: Nobody pays for something they do not receive

| Scenario Verified Live | Exact Observed Result |
|---|---|
| **Last-unit checkout & payment failure restore (`ordD`)** | Reserved `Squeaky Rubber Chew Toy` (`stock_qty` `1 -> 0`); concurrent second checkout failed with `CART_VALIDATION_CONFLICT` (`insufficient_stock`, `available_stock: 0`); `fail_pending_payment_order` restored `stock_qty` back to `1`, leaving `captured_paise = 0`, `customer_net_paid_paise = 0`, `balanced = true`. |
| **Late capture after 15-min timeout (`late_capture`)** | Calling `activate_order_on_capture` on an already-expired `payment_failed` order returned `{"ok": true, "amount_paise": 19900, "late_capture_refund": true}` without resurrecting stock or activating sub-orders. |
| **3-shop partial reject + short-fulfill (`ordB`)** | Captured `72500` paise (`2x Milk @ 6600`, `1x Antiseptic @ 14500`, `2x Cat Food @ 19900`, `5000` delivery). Shop 2 rejected (`14500` queued refund); Shop 3 short-fulfilled `2 -> 1` (`19900` queued refund). Final `refunded_paise = 34400`, `customer_net_paid_paise = 38100` (retained ₹50 delivery because `>= 1` item delivered), `balanced = true`. |
| **All shops reject (`ordE`)** | Both shops rejected -> parent auto-cancelled with `refunded_paise = 26100` (full refund including ₹50 delivery fee), `customer_net_paid_paise = 0`, `balanced = true`. |
| **Mid-route emergency after 1 shop pickup (`ordC`)** | Driver 2 collected Shop 1 (`6600` paise) then reported breakdown -> `status = delivery_failed`, `refunded_paise = 26100`, `customer_net_paid_paise = 0`, `driver_fee_paise = 0`, `platform_loss_paise = 6600`, `balanced = true`. |
| **Door damage + 2-hour dispute (`ordF`)** | `2x Milk @ 6600` + `5000` delivery (`18200` paise). Driver marked `1` damaged at door (`6600` shortfall refund); customer disputed remaining `1` item (`missing`) within 2 hours -> auto-approved (`status = approved`) with `11600` paise refund (including ₹50 delivery fee for full-order loss), `customer_net_paid_paise = 0`, `balanced = true`. |
| **3-strike abuse block** | Customer with `abuse_strikes = 3` rejected on checkout with `{"code": "account_restricted"}`. |

---

### Rule 2: The app always knows exactly what each shop is owed (what it handed over, and nothing more)

- **3-shop fractional 5% calculation (`ordA`)**: Items `4500` (`Bread`), `14500` (`Antiseptic`), `19900` (`Cat Food`) yielded exact 5% `platform_fee_paise` (`225 + 725 + 995 = 1945`) and 95% `shop_net_owed_paise` (`4275 + 13775 + 18905 = 36955`) locked immutably at `driver_confirm_pickup_pin`. `lhs_paise = 43900 = rhs_paise`, `balanced = true`.
- **Stale `manifest_version` rejection (`ordB`)**: Attempting `driver_confirm_pickup_pin` with `manifest_version - 1` returned conflict error before mutating ledger or handoff state.
- **Zero post-handoff shop clawbacks (`ordC`, `ordF`)**: On mid-route breakdown (`ordC`), Shop 1 retained `shop_net_owed_paise = 6270` + `platform_fee_paise = 330` (`platform_loss_paise = 6600`, `balanced = true`). On door damage/dispute (`ordF`), Shop 1 retained `shop_net_owed_paise = 12540` + `platform_fee_paise = 660` (`platform_loss_paise = 18200`, `driver_fee_paise = 5000`, `balanced = true`).

---

### Rule 3: Customers, shops, and drivers see only what is theirs (Postgres RLS + Function Grants)

Verified live via `@supabase/supabase-js` signed in as all 7 seeded users (`Test@1234` verified on `customer1`, `customer2`, `shop.grocery`, `shop.pharmacy`, `shop.pet`, `driver1`, `driver2`) and anonymous `anon` role:

- **Privilege hardening (Migration `0006`)**: Calling `activate_order_on_capture` as `anon` returned Postgres error `42501` (insufficient_privilege); calling `create_checkout_order` directly as `customer1` returned `42501`; `supabase_pat` `get_advisors(security)` confirmed zero remaining `anon` definer or mutable `search_path` warnings.
- **Cross-customer isolation**: `customer2` querying `orders` for `ordA` returned `0` rows.
- **Direct client write protection**: `customer1` `UPDATE orders SET status = 'delivered'` left `ordA` unchanged (`awaiting_shops`).
- **Shop isolation**: `shop.grocery` received `0` rows from `orders`, `0` rows from `customer` contact tables (`shop_contacts` unreadable by customers), and `1` slice row from `sub_orders` (never peer shops' slices).
- **Driver progressive visibility**:
  - Before all shops responded (`ordA`), `driver1` received `0` rows in `driver_jobs`.
  - Rejected shops (`ordB` Shop 2) were excluded from `driver_pickup_stops` (`2` stops shown instead of `3`).
  - While `driver_assigned`, driver received `0` rows from `order_customer_contacts` and `0` rows from `sub_order_pickup_pins`.
  - Once `out_for_delivery`, assigned driver saw `1` row in `order_customer_contacts`; upon `driver_complete_delivery`, both `order_customer_contacts` and `driver_manifest_items` immediately dropped back to `0` rows.
- **Concurrency races**:
  - `Promise.all` concurrent `driver_claim_job` (`ordA`): `driver2` won, `driver1` received `409` conflict.
  - `driver_unassign_pre_pickup` (`ordC`): rotated Shop 1 pickup PIN and blocked `driver1` from reclaiming (`409`).
  - `Promise.all` `customer_cancel_order` vs `shop_respond_sub_order` (`ordRace`): `customer_cancel` committed first (`status = cancelled`, `refunded_paise = 11600`, `balanced = true`), shop accept rejected (`409`).

---

### Rule 4: The customer always knows what is coming, what is not, and what they paid

- Every `order_items` row explicitly tracks `ordered_qty`, `accepted_qty`, `packed_qty`, `handed_over_qty`, `delivered_qty`, and `refunded_qty` (monotonically bounded by SQL CHECK constraints).
- Partial acceptance (`ordB`: `2 -> 1` Cat Food), shop rejection (`ordB`: Antiseptic `rejected`), pickup cancellation, door damage (`ordF`: `2 -> 1` Milk), and post-delivery disputes (`ordF`: missing `1` Milk) immediately write itemized `refund_outbox` + `customer_refund_entries` rows reflected in `customer_net_paid_paise = captured_paise - sum(refunds)`.

---

## Reproducing Locally

With `SUPABASE_URL`, `SUPABASE_ANON_KEY`, and `SUPABASE_SERVICE_ROLE_KEY` set in root `.env`:

```bash
node tests/verify_invariants.mjs
```
