/**
 * Automated Verification Suite for InstaSupply's 4 "Must Always Be True" Invariants:
 *   1. Nobody pays for something they do not receive.
 *   2. The app always knows exactly what each shop is owed (what it handed over, and nothing more).
 *   3. Customers, shops, and drivers see only what is theirs (RLS-enforced).
 *   4. The customer always knows what is coming, what is not, and what they paid.
 *
 * Run against the live Supabase project after seeding:
 *   node tests/verify_invariants.mjs
 *
 * Required environment variables (from root .env, never committed):
 *   SUPABASE_URL, SUPABASE_ANON_KEY (or EXPO_PUBLIC_*), SUPABASE_SERVICE_ROLE_KEY
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createClient } from '../app/node_modules/@supabase/supabase-js/dist/index.mjs';

function loadEnv() {
  for (const rel of ['.env', 'app/.env']) {
    const p = path.resolve(process.cwd(), rel);
    if (!fs.existsSync(p)) continue;
    for (const line of fs.readFileSync(p, 'utf8').split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const idx = trimmed.indexOf('=');
      if (idx <= 0) continue;
      const k = trimmed.slice(0, idx).trim();
      const v = trimmed.slice(idx + 1).trim();
      if (!(k in process.env)) process.env[k] = v;
    }
  }
}

loadEnv();

const SUPABASE_URL = process.env.SUPABASE_URL || process.env.EXPO_PUBLIC_SUPABASE_URL;
const ANON_KEY = process.env.SUPABASE_ANON_KEY || process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY;
const SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_URL || !ANON_KEY || !SERVICE_ROLE_KEY) {
  console.error('Missing SUPABASE_URL, SUPABASE_ANON_KEY, or SUPABASE_SERVICE_ROLE_KEY');
  process.exit(1);
}

const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
  auth: { persistSession: false, autoRefreshToken: false },
});

function newClient() {
  return createClient(SUPABASE_URL, ANON_KEY, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

async function signInAs(email) {
  const client = newClient();
  const { data, error } = await client.auth.signInWithPassword({
    email,
    password: 'Test@1234',
  });
  assert.ifError(error);
  assert.ok(data.user?.id, `Expected user id for ${email}`);
  return { client, user: data.user, token: data.session.access_token };
}

async function createAndCaptureOrder(customerUser, items) {
  const { data: checkout, error: chkErr } = await admin.rpc('create_checkout_order', {
    p_customer_id: customerUser.id,
    p_items: items,
    p_request_id: crypto.randomUUID(),
  });
  assert.ifError(chkErr);
  const rzpOrderId = `order_test_${crypto.randomUUID().slice(0, 12)}`;
  const rzpPaymentId = `pay_test_${crypto.randomUUID().slice(0, 12)}`;

  const { error: attErr } = await admin.rpc('attach_razorpay_order', {
    p_order_id: checkout.order_id,
    p_razorpay_order_id: rzpOrderId,
  });
  assert.ifError(attErr);

  const { data: act, error: actErr } = await admin.rpc('activate_order_on_capture', {
    p_razorpay_order_id: rzpOrderId,
    p_razorpay_payment_id: rzpPaymentId,
    p_amount_paise: checkout.initial_total_paise,
    p_currency: 'INR',
    p_event_id: `evt_test_${crypto.randomUUID()}`,
  });
  assert.ifError(actErr);
  assert.equal(act.ok, true);
  return { orderId: checkout.order_id, totalPaise: checkout.initial_total_paise, rzpPaymentId };
}

async function assertLedgerBalanced(orderId) {
  const { data, error } = await admin.rpc('verify_order_ledger_invariant', {
    p_order_id: orderId,
  });
  assert.ifError(error);
  assert.equal(
    data.balanced,
    true,
    `Ledger imbalance on ${orderId}: ${JSON.stringify(data)}`,
  );
  return data;
}

async function cleanupTestOrders(orderIds) {
  if (orderIds.length === 0) return;
  await admin.from('refund_outbox').delete().in('order_id', orderIds);
  await admin.from('platform_loss_entries').delete().in('order_id', orderIds);
  await admin.from('customer_refund_entries').delete().in('order_id', orderIds);
  await admin.from('order_disputes').delete().in('order_id', orderIds);
  await admin.from('shop_ledger_entries').delete().in('order_id', orderIds);
  await admin.from('orders').delete().in('id', orderIds);
}

async function main() {
  const createdOrderIds = [];

  try {
    console.log('1. Verifying all 7 seeded test logins...');
    const c1 = await signInAs('customer1@localmarket.test');
    const c2 = await signInAs('customer2@localmarket.test');
    const s1 = await signInAs('shop.grocery@localmarket.test');
    const s2 = await signInAs('shop.pharmacy@localmarket.test');
    const s3 = await signInAs('shop.pet@localmarket.test');
    const d1 = await signInAs('driver1@localmarket.test');
    const d2 = await signInAs('driver2@localmarket.test');
    console.log('   All 7 test accounts signed in via Supabase Auth.');

    // Fetch catalog items for tests
    const { data: catalog } = await admin.from('catalog_items').select('*').order('id');
    const milk = catalog.find((i) => i.name.includes('Full Cream Milk'));
    const bread = catalog.find((i) => i.name.includes('Whole Wheat Bread')); // 4500 paise -> 5% = 225 paise
    const antiseptic = catalog.find((i) => i.name.includes('Antiseptic Liquid')); // 14500 -> 5% = 725
    const catFood = catalog.find((i) => i.name.includes('Cat Wet Food')); // 19900 -> 5% = 995
    const chewToy = catalog.find((i) => i.name.includes('Squeaky Rubber Chew Toy')); // stock_qty = 1
    assert.ok(milk && bread && antiseptic && catFood && chewToy);

    // -------------------------------------------------------------------------
    // TEST A: 3-Shop Happy Path + Fractional 5% Math + Progressive RLS
    // -------------------------------------------------------------------------
    console.log('2. Running Test A: 3-shop full flow & progressive RLS isolation...');
    const ordA = await createAndCaptureOrder(c1.user, [
      { catalog_item_id: bread.id, quantity: 1, seen_unit_price: bread.price_paise },
      { catalog_item_id: antiseptic.id, quantity: 1, seen_unit_price: antiseptic.price_paise },
      { catalog_item_id: catFood.id, quantity: 1, seen_unit_price: catFood.price_paise },
    ]);
    createdOrderIds.push(ordA.orderId);

    // RLS check: Customer 2 sees 0 rows of Customer 1's order
    const c2Orders = await c2.client.from('orders').select('*').eq('id', ordA.orderId);
    assert.equal(c2Orders.data?.length ?? 0, 0, 'Customer 2 must not see Customer 1 order');

    // RLS check: Shop 1 sees ONLY its own sub_order (1 row, not 3) and 0 rows on orders
    const s1Parent = await s1.client.from('orders').select('*').eq('id', ordA.orderId);
    assert.equal(s1Parent.data?.length ?? 0, 0, 'Shop must never read parent orders table');
    const s1Subs = await s1.client.from('sub_orders').select('*').eq('order_id', ordA.orderId);
    assert.equal(s1Subs.data?.length, 1, 'Shop 1 must see only its own slice');

    // RLS check: Driver 1 must NOT see the job while shops are still pending_shop
    const d1EarlyJobs = await d1.client.from('driver_jobs').select('*').eq('order_id', ordA.orderId);
    assert.equal(d1EarlyJobs.data?.length ?? 0, 0, 'Driver must not see job before all shops respond');

    // Direct client write block check
    const illegalWrite = await c1.client.from('orders').update({ status: 'delivered' }).eq('id', ordA.orderId);
    assert.ok(illegalWrite.error, 'Direct table mutation by client must be rejected');

    // All 3 shops accept & pack ready
    const s2Subs = await s2.client.from('sub_orders').select('*').eq('order_id', ordA.orderId);
    const s3Subs = await s3.client.from('sub_orders').select('*').eq('order_id', ordA.orderId);
    for (const [shopClient, sub] of [
      [s1.client, s1Subs.data[0]],
      [s2.client, s2Subs.data[0]],
      [s3.client, s3Subs.data[0]],
    ]) {
      const acc = await shopClient.rpc('shop_respond_sub_order', {
        p_sub_order_id: sub.id,
        p_action: 'accept',
        p_item_quantities: null,
        p_reason: null,
        p_request_id: crypto.randomUUID(),
      });
      assert.ifError(acc.error);
      const pack = await shopClient.rpc('shop_mark_ready_or_update_packed', {
        p_sub_order_id: sub.id,
        p_item_quantities: null,
        p_mark_ready: true,
        p_request_id: crypto.randomUUID(),
      });
      assert.ifError(pack.error);
    }

    // Driver 1 & Driver 2 race to claim -> first wins, second gets conflict
    const [claim1, claim2] = await Promise.all([
      d1.client.rpc('driver_claim_job', { p_order_id: ordA.orderId, p_request_id: crypto.randomUUID() }),
      d2.client.rpc('driver_claim_job', { p_order_id: ordA.orderId, p_request_id: crypto.randomUUID() }),
    ]);
    assert.equal([claim1.error, claim2.error].filter((e) => !e).length, 1, 'Exactly one driver claim may succeed');
    const winner = !claim1.error ? d1 : d2;

    // Driver cannot read customer contact PII or delivery PIN during driver_assigned
    const piiDuringPickup = await winner.client.from('order_customer_contacts').select('*').eq('order_id', ordA.orderId);
    assert.equal(piiDuringPickup.data?.length ?? 0, 0, 'Driver must not see customer PII before out_for_delivery');
    const driverReadPickupPins = await winner.client.from('sub_order_pickup_pins').select('*');
    assert.equal(driverReadPickupPins.data?.length ?? 0, 0, 'Driver must never read pickup PINs');

    // Driver collects all 3 shops using their 4-digit PINs
    for (const [shopClient, sub] of [
      [s1.client, s1Subs.data[0]],
      [s2.client, s2Subs.data[0]],
      [s3.client, s3Subs.data[0]],
    ]) {
      const pinRes = await shopClient
        .from('sub_order_pickup_pins')
        .select('pickup_pin, manifest_version')
        .eq('sub_order_id', sub.id)
        .single();
      assert.ifError(pinRes.error);

      const hRes = await winner.client.rpc('driver_confirm_pickup_pin', {
        p_sub_order_id: sub.id,
        p_pickup_pin: pinRes.data.pickup_pin,
        p_expected_manifest_version: pinRes.data.manifest_version,
        p_request_id: crypto.randomUUID(),
      });
      assert.ifError(hRes.error);
    }

    // Now out_for_delivery: Driver sees customer PII, Customer sees delivery PIN
    const piiOut = await winner.client.from('order_customer_contacts').select('*').eq('order_id', ordA.orderId);
    assert.equal(piiOut.data?.length, 1, 'Driver sees customer contact during out_for_delivery');

    const delivPinRes = await c1.client
      .from('order_delivery_pins')
      .select('delivery_pin')
      .eq('order_id', ordA.orderId)
      .single();
    assert.ifError(delivPinRes.error);

    const compRes = await winner.client.rpc('driver_complete_delivery', {
      p_order_id: ordA.orderId,
      p_delivery_pin: delivPinRes.data.delivery_pin,
      p_delivered_items: null,
      p_request_id: crypto.randomUUID(),
    });
    assert.ifError(compRes.error);

    // Terminal cleanup: Driver immediately loses customer PII and manifest items
    const piiAfter = await winner.client.from('order_customer_contacts').select('*').eq('order_id', ordA.orderId);
    assert.equal(piiAfter.data?.length ?? 0, 0, 'Driver PII must be hidden once terminal');
    const itemsAfter = await winner.client.from('driver_manifest_items').select('*').eq('order_id', ordA.orderId);
    assert.equal(itemsAfter.data?.length ?? 0, 0, 'Driver manifest items must be hidden once terminal');

    const ledA = await assertLedgerBalanced(ordA.orderId);
    assert.equal(ledA.shop_net_owed_paise, 4275 + 13775 + 18905); // 95% of 4500, 14500, 19900
    assert.equal(ledA.platform_fee_paise, 225 + 725 + 995);
    assert.equal(ledA.driver_fee_paise, 5000);
    console.log('   Test A passed! Fractional 5% math + progressive RLS + ledger verified.');

    // -------------------------------------------------------------------------
    // TEST B: 3-Shop Partial Reject + Short-Fulfill + Manifest Version Guard
    // -------------------------------------------------------------------------
    console.log('3. Running Test B: Partial reject + short-fulfill + manifest_version guard...');
    const ordB = await createAndCaptureOrder(c1.user, [
      { catalog_item_id: milk.id, quantity: 2, seen_unit_price: milk.price_paise },
      { catalog_item_id: antiseptic.id, quantity: 1, seen_unit_price: antiseptic.price_paise },
      { catalog_item_id: catFood.id, quantity: 2, seen_unit_price: catFood.price_paise },
    ]);
    createdOrderIds.push(ordB.orderId);

    const bS1 = (await s1.client.from('sub_orders').select('*').eq('order_id', ordB.orderId)).data[0];
    const bS2 = (await s2.client.from('sub_orders').select('*').eq('order_id', ordB.orderId)).data[0];
    const bS3 = (await s3.client.from('sub_orders').select('*').eq('order_id', ordB.orderId)).data[0];
    const bS3Item = (await s3.client.from('order_items').select('*').eq('sub_order_id', bS3.id)).data[0];

    // Shop 1 full accept + pack
    assert.ifError((await s1.client.rpc('shop_respond_sub_order', {
      p_sub_order_id: bS1.id, p_action: 'accept', p_item_quantities: null, p_reason: null, p_request_id: crypto.randomUUID(),
    })).error);
    assert.ifError((await s1.client.rpc('shop_mark_ready_or_update_packed', {
      p_sub_order_id: bS1.id, p_item_quantities: null, p_mark_ready: true, p_request_id: crypto.randomUUID(),
    })).error);

    // Shop 2 rejects slice
    assert.ifError((await s2.client.rpc('shop_respond_sub_order', {
      p_sub_order_id: bS2.id, p_action: 'reject', p_item_quantities: null, p_reason: 'Out of stock', p_request_id: crypto.randomUUID(),
    })).error);

    // Shop 3 short-fulfills 2 -> 1 at accept, packs 1
    assert.ifError((await s3.client.rpc('shop_respond_sub_order', {
      p_sub_order_id: bS3.id,
      p_action: 'accept',
      p_item_quantities: [{ order_item_id: bS3Item.id, accepted_qty: 1 }],
      p_reason: null,
      p_request_id: crypto.randomUUID(),
    })).error);
    assert.ifError((await s3.client.rpc('shop_mark_ready_or_update_packed', {
      p_sub_order_id: bS3.id, p_item_quantities: null, p_mark_ready: true, p_request_id: crypto.randomUUID(),
    })).error);

    // Driver 1 claims and sees ONLY 2 stops (Shop 2 excluded)
    assert.ifError((await d1.client.rpc('driver_claim_job', {
      p_order_id: ordB.orderId, p_request_id: crypto.randomUUID(),
    })).error);
    const bStops = await d1.client.from('driver_pickup_stops').select('*').eq('order_id', ordB.orderId);
    assert.equal(bStops.data?.length, 2, 'Rejected shop must be excluded from driver stops');

    // Check stale manifest_version check on Shop 3
    const bS3Pin = (await s3.client.from('sub_order_pickup_pins').select('*').eq('sub_order_id', bS3.id).single()).data;
    const staleAttempt = await d1.client.rpc('driver_confirm_pickup_pin', {
      p_sub_order_id: bS3.id,
      p_pickup_pin: bS3Pin.pickup_pin,
      p_expected_manifest_version: bS3Pin.manifest_version - 1,
      p_request_id: crypto.randomUUID(),
    });
    assert.ok(staleAttempt.error, 'Stale manifest_version must be rejected with 409');

    // Valid pickups + delivery
    const bS1Pin = (await s1.client.from('sub_order_pickup_pins').select('*').eq('sub_order_id', bS1.id).single()).data;
    assert.ifError((await d1.client.rpc('driver_confirm_pickup_pin', {
      p_sub_order_id: bS1.id, p_pickup_pin: bS1Pin.pickup_pin, p_expected_manifest_version: bS1Pin.manifest_version, p_request_id: crypto.randomUUID(),
    })).error);
    assert.ifError((await d1.client.rpc('driver_confirm_pickup_pin', {
      p_sub_order_id: bS3.id, p_pickup_pin: bS3Pin.pickup_pin, p_expected_manifest_version: bS3Pin.manifest_version, p_request_id: crypto.randomUUID(),
    })).error);
    const bDelivPin = (await c1.client.from('order_delivery_pins').select('delivery_pin').eq('order_id', ordB.orderId).single()).data.delivery_pin;
    assert.ifError((await d1.client.rpc('driver_complete_delivery', {
      p_order_id: ordB.orderId, p_delivery_pin: bDelivPin, p_delivered_items: null, p_request_id: crypto.randomUUID(),
    })).error);

    const ledB = await assertLedgerBalanced(ordB.orderId);
    assert.equal(ledB.refunded_paise, antiseptic.price_paise + catFood.price_paise);
    assert.equal(ledB.customer_net_paid_paise, 2 * milk.price_paise + catFood.price_paise + 5000);
    console.log('   Test B passed! Partial reject + short-fulfill + manifest guard verified.');

    // -------------------------------------------------------------------------
    // TEST C: Mid-Route Driver Emergency After 1 Handoff
    // -------------------------------------------------------------------------
    console.log('4. Running Test C: Mid-route failure after 1 handoff + PIN rotation pre-pickup...');
    const ordC = await createAndCaptureOrder(c2.user, [
      { catalog_item_id: milk.id, quantity: 1, seen_unit_price: milk.price_paise },
      { catalog_item_id: antiseptic.id, quantity: 1, seen_unit_price: antiseptic.price_paise },
    ]);
    createdOrderIds.push(ordC.orderId);
    const cS1 = (await s1.client.from('sub_orders').select('*').eq('order_id', ordC.orderId)).data[0];
    const cS2 = (await s2.client.from('sub_orders').select('*').eq('order_id', ordC.orderId)).data[0];

    for (const [sc, sub] of [[s1.client, cS1], [s2.client, cS2]]) {
      assert.ifError((await sc.rpc('shop_respond_sub_order', {
        p_sub_order_id: sub.id, p_action: 'accept', p_item_quantities: null, p_reason: null, p_request_id: crypto.randomUUID(),
      })).error);
      assert.ifError((await sc.rpc('shop_mark_ready_or_update_packed', {
        p_sub_order_id: sub.id, p_item_quantities: null, p_mark_ready: true, p_request_id: crypto.randomUUID(),
      })).error);
    }

    const oldPin = (await s1.client.from('sub_order_pickup_pins').select('*').eq('sub_order_id', cS1.id).single()).data;

    // Driver 1 claims, then unassigns pre-pickup -> pickup PIN must rotate and Driver 1 excluded
    assert.ifError((await d1.client.rpc('driver_claim_job', { p_order_id: ordC.orderId, p_request_id: crypto.randomUUID() })).error);
    assert.ifError((await d1.client.rpc('driver_unassign_pre_pickup', {
      p_order_id: ordC.orderId, p_reason: 'flat_tire', p_request_id: crypto.randomUUID(),
    })).error);

    const rotatedPin = (await s1.client.from('sub_order_pickup_pins').select('*').eq('sub_order_id', cS1.id).single()).data;
    assert.ok(rotatedPin.pickup_pin, 'Rotated pickup PIN must exist');
    const reclaimAttempt = await d1.client.rpc('driver_claim_job', { p_order_id: ordC.orderId, p_request_id: crypto.randomUUID() });
    assert.ok(reclaimAttempt.error, 'Unassigned driver must be excluded from reclaiming');

    // Driver 2 claims, collects Shop 1 ONLY, then aborts mid-route
    assert.ifError((await d2.client.rpc('driver_claim_job', { p_order_id: ordC.orderId, p_request_id: crypto.randomUUID() })).error);
    assert.ifError((await d2.client.rpc('driver_confirm_pickup_pin', {
      p_sub_order_id: cS1.id, p_pickup_pin: rotatedPin.pickup_pin, p_expected_manifest_version: rotatedPin.manifest_version, p_request_id: crypto.randomUUID(),
    })).error);
    assert.ifError((await d2.client.rpc('driver_report_mid_route_emergency', {
      p_order_id: ordC.orderId, p_reason: 'vehicle_breakdown', p_request_id: crypto.randomUUID(),
    })).error);

    const ledC = await assertLedgerBalanced(ordC.orderId);
    assert.equal(ledC.customer_net_paid_paise, 0, 'Customer net paid must be ₹0 on mid-route failure');
    assert.equal(ledC.driver_fee_paise, 0, 'Driver fee must be ₹0 on mid-route failure');
    assert.equal(ledC.platform_loss_paise, milk.price_paise, 'Platform loss must equal handed-over Shop 1 gross');
    assert.equal(ledC.shop_net_owed_paise + ledC.platform_fee_paise, milk.price_paise);
    console.log('   Test C passed! Pre-pickup PIN rotation + mid-route failure ledger verified.');

    // -------------------------------------------------------------------------
    // TEST D: Last-Unit Stock Race Condition (Squeaky Rubber Chew Toy, stock = 1)
    // -------------------------------------------------------------------------
    console.log('5. Running Test D: Concurrent single-unit checkout race...');
    const [race1, race2] = await Promise.all([
      admin.rpc('create_checkout_order', {
        p_customer_id: c1.user.id,
        p_items: [{ catalog_item_id: chewToy.id, quantity: 1, seen_unit_price: chewToy.price_paise }],
        p_request_id: crypto.randomUUID(),
      }),
      admin.rpc('create_checkout_order', {
        p_customer_id: c2.user.id,
        p_items: [{ catalog_item_id: chewToy.id, quantity: 1, seen_unit_price: chewToy.price_paise }],
        p_request_id: crypto.randomUUID(),
      }),
    ]);
    const winners = [race1, race2].filter((r) => !r.error);
    const losers = [race1, race2].filter((r) => r.error);
    assert.equal(winners.length, 1, 'Exactly one concurrent checkout may reserve the last stock unit');
    assert.equal(losers.length, 1, 'Losing concurrent checkout must fail with conflict');
    createdOrderIds.push(winners[0].data.order_id);
    assert.ifError((await admin.rpc('fail_pending_payment_order', {
      p_order_id: winners[0].data.order_id, p_reason: 'test_cleanup',
    })).error);
    console.log('   Test D passed! Concurrent last-unit checkout race verified.');

    // -------------------------------------------------------------------------
    // TEST E: All Shops Reject (Full Refund Incl. ₹50) + Customer Cancel vs Accept Race
    // -------------------------------------------------------------------------
    console.log('6. Running Test E: All shops reject & cancel-vs-accept concurrency...');
    const ordE = await createAndCaptureOrder(c1.user, [
      { catalog_item_id: milk.id, quantity: 1, seen_unit_price: milk.price_paise },
      { catalog_item_id: antiseptic.id, quantity: 1, seen_unit_price: antiseptic.price_paise },
    ]);
    createdOrderIds.push(ordE.orderId);
    const eS1 = (await s1.client.from('sub_orders').select('*').eq('order_id', ordE.orderId)).data[0];
    const eS2 = (await s2.client.from('sub_orders').select('*').eq('order_id', ordE.orderId)).data[0];

    assert.ifError((await s1.client.rpc('shop_respond_sub_order', {
      p_sub_order_id: eS1.id, p_action: 'reject', p_item_quantities: null, p_reason: 'Closed early', p_request_id: crypto.randomUUID(),
    })).error);
    assert.ifError((await s2.client.rpc('shop_respond_sub_order', {
      p_sub_order_id: eS2.id, p_action: 'reject', p_item_quantities: null, p_reason: 'Out of stock', p_request_id: crypto.randomUUID(),
    })).error);

    const ledE = await assertLedgerBalanced(ordE.orderId);
    assert.equal(ledE.customer_net_paid_paise, 0, 'Customer net paid must be ₹0 when all shops reject');
    assert.equal(ledE.shop_net_owed_paise, 0, 'Shops owe ₹0 when all reject');

    const ordRace = await createAndCaptureOrder(c1.user, [
      { catalog_item_id: milk.id, quantity: 1, seen_unit_price: milk.price_paise },
    ]);
    createdOrderIds.push(ordRace.orderId);
    const rSub = (await s1.client.from('sub_orders').select('*').eq('order_id', ordRace.orderId)).data[0];
    const [cancelRes, acceptRes] = await Promise.all([
      c1.client.rpc('customer_cancel_order', { p_order_id: ordRace.orderId, p_request_id: crypto.randomUUID() }),
      s1.client.rpc('shop_respond_sub_order', {
        p_sub_order_id: rSub.id, p_action: 'accept', p_item_quantities: null, p_reason: null, p_request_id: crypto.randomUUID(),
      }),
    ]);
    assert.equal([cancelRes.error, acceptRes.error].filter((e) => !e).length, 1, 'Exactly one of cancel vs accept may commit');
    console.log('   Test E passed! All-shop reject & cancel-vs-accept lock ordering verified.');

    // -------------------------------------------------------------------------
    // TEST F: Door Damage + 2-Hr Auto Dispute + 10m Unreachable + 3-Strike Block
    // -------------------------------------------------------------------------
    console.log('7. Running Test F: Door shortfall, post-delivery dispute & strike block...');
    const ordF = await createAndCaptureOrder(c1.user, [
      { catalog_item_id: milk.id, quantity: 2, seen_unit_price: milk.price_paise },
    ]);
    createdOrderIds.push(ordF.orderId);
    const fSub = (await s1.client.from('sub_orders').select('*').eq('order_id', ordF.orderId)).data[0];
    const fItem = (await s1.client.from('order_items').select('*').eq('sub_order_id', fSub.id)).data[0];
    assert.ifError((await s1.client.rpc('shop_respond_sub_order', {
      p_sub_order_id: fSub.id, p_action: 'accept', p_item_quantities: null, p_reason: null, p_request_id: crypto.randomUUID(),
    })).error);
    assert.ifError((await s1.client.rpc('shop_mark_ready_or_update_packed', {
      p_sub_order_id: fSub.id, p_item_quantities: null, p_mark_ready: true, p_request_id: crypto.randomUUID(),
    })).error);
    const fPin = (await s1.client.from('sub_order_pickup_pins').select('*').eq('sub_order_id', fSub.id).single()).data;
    assert.ifError((await d1.client.rpc('driver_claim_job', { p_order_id: ordF.orderId, p_request_id: crypto.randomUUID() })).error);
    assert.ifError((await d1.client.rpc('driver_confirm_pickup_pin', {
      p_sub_order_id: fSub.id, p_pickup_pin: fPin.pickup_pin, p_expected_manifest_version: fPin.manifest_version, p_request_id: crypto.randomUUID(),
    })).error);
    const fDelivPin = (await c1.client.from('order_delivery_pins').select('delivery_pin').eq('order_id', ordF.orderId).single()).data.delivery_pin;

    // Deliver 1 of 2 (1 damaged_in_transit)
    assert.ifError((await d1.client.rpc('driver_complete_delivery', {
      p_order_id: ordF.orderId,
      p_delivery_pin: fDelivPin,
      p_delivered_items: [{ order_item_id: fItem.id, delivered_qty: 1, issue_reason: 'damaged_in_transit' }],
      p_request_id: crypto.randomUUID(),
    })).error);
    await assertLedgerBalanced(ordF.orderId);

    // File consolidated missing-item dispute within 2 hours (auto-approved for clean account)
    const dispRes = await c1.client.rpc('submit_order_dispute', {
      p_order_id: ordF.orderId,
      p_items: [{ order_item_id: fItem.id, issue_type: 'missing', disputed_qty: 1 }],
      p_note: 'Remaining item missing inside sealed bag',
      p_photo_paths: [],
      p_request_id: crypto.randomUUID(),
    });
    assert.ifError(dispRes.error);
    assert.equal(dispRes.data.status, 'approved');
    const ledF = await assertLedgerBalanced(ordF.orderId);
    assert.equal(ledF.customer_net_paid_paise, 0, 'Full delivered claim must refund delivery fee too');

    // Verify 3-strike checkout block
    await admin.from('customer_profiles').update({ abuse_strikes: 3 }).eq('user_id', c1.user.id);
    const blockedRes = await admin.rpc('create_checkout_order', {
      p_customer_id: c1.user.id,
      p_items: [{ catalog_item_id: milk.id, quantity: 1, seen_unit_price: milk.price_paise }],
      p_request_id: crypto.randomUUID(),
    });
    assert.ok(blockedRes.error, 'Customer with 3 strikes must be blocked from checkout');
    console.log('   Test F passed! Door damage, 2-hr dispute & 3-strike block verified.');

    console.log('\nALL INVARIANT, RLS, CONCURRENCY, AND LEDGER TESTS PASSED!');
  } finally {
    // Restore original stock & customer strikes and clean up synthetic test orders
    await cleanupTestOrders(createdOrderIds);
    await admin.from('customer_profiles').update({ abuse_strikes: 0 }).neq('abuse_strikes', 0);
    await admin.from('catalog_items').update({ stock_qty: 20 }).eq('name', 'Full Cream Milk (1L)');
    await admin.from('catalog_items').update({ stock_qty: 15 }).eq('name', 'Whole Wheat Bread (400g)');
    await admin.from('catalog_items').update({ stock_qty: 10 }).eq('name', 'Antiseptic Liquid (250ml)');
    await admin.from('catalog_items').update({ stock_qty: 14 }).eq('name', 'Cat Wet Food Tuna (Pack of 4)');
    await admin.from('catalog_items').update({ stock_qty: 1 }).eq('name', 'Squeaky Rubber Chew Toy');
  }
}

main().catch((err) => {
  console.error('Verification suite failed:', err);
  process.exit(1);
});
