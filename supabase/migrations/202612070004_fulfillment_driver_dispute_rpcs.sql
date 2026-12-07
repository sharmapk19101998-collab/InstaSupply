-- =============================================================================
-- Migration 0004: Shop, Driver, Dispute, Timeout & Reconciliation RPCs
-- Canonical lock order: orders -> sub_orders (id) -> order_items (id) -> catalog_items (id)
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. Shared Internal Helpers for Mid-Route Fail, Pre-Pickup Requeue, Pickup Cancel
-- -----------------------------------------------------------------------------

create or replace function private.cancel_no_driver_available(p_order_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_order public.orders%rowtype;
  v_already_refunded integer;
  v_refund_total integer;
begin
  select * into v_order from public.orders where id = p_order_id for update;
  if not found or v_order.status not in ('preparing', 'driver_assigned') then
    return jsonb_build_object('ok', false, 'noop', true);
  end if;

  perform 1 from public.sub_orders where order_id = v_order.id order by id for update;

  -- Verify zero handed_over sub_orders
  if exists (select 1 from public.sub_orders where order_id = v_order.id and status = 'handed_over') then
    return jsonb_build_object('ok', false, 'reason', 'already_handed_over');
  end if;

  -- Post-acceptance cancellation: do NOT auto-increment stock_qty (Decision 21)
  update public.order_items oi
  set
    accepted_qty = coalesce(oi.accepted_qty, 0),
    packed_qty = coalesce(oi.packed_qty, 0),
    handed_over_qty = coalesce(oi.handed_over_qty, 0),
    delivered_qty = 0,
    refunded_qty = oi.ordered_qty
  where oi.order_id = v_order.id;

  update public.sub_orders
  set
    status = 'cancelled',
    failure_reason = 'no_driver_available',
    driver_first_name = null,
    driver_milestone_label = null,
    updated_at = now()
  where order_id = v_order.id and status in ('accepted', 'ready_for_pickup');

  delete from public.sub_order_pickup_pins
  where sub_order_id in (select id from public.sub_orders where order_id = v_order.id);

  update public.orders
  set
    status = 'cancelled',
    failure_reason = 'no_driver_available',
    driver_contact_phone = null,
    driver_milestone = null,
    updated_at = now()
  where id = v_order.id;

  select coalesce(sum(amount_paise), 0)::integer into v_already_refunded
  from public.customer_refund_entries
  where order_id = v_order.id;

  v_refund_total := greatest(v_order.captured_paise - v_already_refunded, 0);

  if v_refund_total > 0 and v_order.razorpay_payment_id is not null then
    perform private.enqueue_refund(
      v_order.id,
      null,
      null,
      v_order.customer_id,
      v_order.razorpay_payment_id,
      v_refund_total,
      not v_order.delivery_fee_refunded,
      'no_driver_available',
      'no_driver:' || v_order.id::text
    );
  end if;

  insert into private.order_events (order_id, actor_role, event_type, payload)
  values (v_order.id, 'system', 'order_cancelled_no_driver', jsonb_build_object('refund_paise', v_refund_total));

  perform private.sync_driver_views(v_order.id);

  return jsonb_build_object('ok', true, 'order_id', v_order.id, 'status', 'cancelled', 'refund_paise', v_refund_total);
end;
$$;

create or replace function private.requeue_pre_pickup_driver(
  p_order_id uuid,
  p_reason text,
  p_actor_id uuid,
  p_actor_role text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_order public.orders%rowtype;
  v_so record;
  v_prev_driver uuid;
  v_new_count integer;
  v_new_deadline timestamptz;
begin
  select * into v_order from public.orders where id = p_order_id for update;
  if not found or v_order.status <> 'driver_assigned' then
    perform private.raise_http_error(409, 'INVALID_ORDER_STATE', 'Order is not in driver_assigned state');
  end if;

  perform 1 from public.sub_orders where order_id = v_order.id order by id for update;

  if exists (select 1 from public.sub_orders where order_id = v_order.id and status = 'handed_over') then
    perform private.raise_http_error(409, 'HANDOFF_ALREADY_STARTED', 'Cannot unassign pre-pickup once any shop has handed over items');
  end if;

  v_prev_driver := v_order.driver_id;
  v_new_count := v_order.reassignment_count + 1;

  -- Escalation cap: max 2 reassignments and 45 minutes from initial dispatch (Decision 22)
  if v_new_count > 2 or now() >= (v_order.initial_dispatch_at + interval '45 minutes') then
    update public.orders
    set
      excluded_driver_ids = case
        when v_prev_driver is not null and not (v_prev_driver = any(excluded_driver_ids))
        then array_append(excluded_driver_ids, v_prev_driver)
        else excluded_driver_ids
      end,
      updated_at = now()
    where id = v_order.id;
    return private.cancel_no_driver_available(v_order.id);
  end if;

  v_new_deadline := least(
    now() + interval '15 minutes',
    v_order.initial_dispatch_at + interval '45 minutes'
  );

  update public.orders
  set
    driver_id = null,
    status = 'preparing',
    driver_first_name = null,
    driver_contact_phone = null,
    driver_milestone = null,
    driver_claimed_at = null,
    last_driver_activity_at = null,
    reassignment_count = v_new_count,
    driver_assign_deadline_at = v_new_deadline,
    excluded_driver_ids = case
      when v_prev_driver is not null and not (v_prev_driver = any(excluded_driver_ids))
      then array_append(excluded_driver_ids, v_prev_driver)
      else excluded_driver_ids
    end,
    updated_at = now()
  where id = v_order.id;

  -- Clear shop arrived_at, driver info, and rotate 4-digit pickup PINs for all ready_for_pickup slices
  update public.sub_orders
  set
    arrived_at = null,
    driver_first_name = null,
    driver_milestone_label = null,
    updated_at = now()
  where order_id = v_order.id and status in ('accepted', 'ready_for_pickup');

  for v_so in
    select id, shop_id, manifest_version
    from public.sub_orders
    where order_id = v_order.id and status = 'ready_for_pickup'
    order by id
  loop
    insert into public.sub_order_pickup_pins (sub_order_id, shop_id, pickup_pin, manifest_version)
    values (v_so.id, v_so.shop_id, private.generate_pin4(), v_so.manifest_version)
    on conflict (sub_order_id) do update set
      pickup_pin = excluded.pickup_pin,
      manifest_version = excluded.manifest_version,
      created_at = now();
  end loop;

  insert into private.order_events (order_id, actor_id, actor_role, event_type, payload)
  values (
    v_order.id,
    p_actor_id,
    p_actor_role,
    'driver_unassigned_pre_pickup',
    jsonb_build_object('previous_driver_id', v_prev_driver, 'reason', p_reason, 'reassignment_count', v_new_count)
  );

  perform private.sync_driver_views(v_order.id);

  return jsonb_build_object(
    'ok', true,
    'order_id', v_order.id,
    'status', 'preparing',
    'reassignment_count', v_new_count
  );
end;
$$;

create or replace function private.fail_mid_route_internal(
  p_order_id uuid,
  p_reason text,
  p_actor_id uuid,
  p_actor_role text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_order public.orders%rowtype;
  v_already_refunded integer;
  v_refund_total integer;
  v_gross_handed integer;
begin
  select * into v_order from public.orders where id = p_order_id for update;
  if not found or v_order.status not in ('driver_assigned', 'out_for_delivery') then
    perform private.raise_http_error(409, 'INVALID_ORDER_STATE', 'Order is not active with a driver');
  end if;

  perform 1 from public.sub_orders where order_id = v_order.id order by id for update;

  if not exists (select 1 from public.sub_orders where order_id = v_order.id and status = 'handed_over') then
    perform private.raise_http_error(409, 'NO_HANDED_OVER_ITEMS', 'Mid-route failure requires at least one handed_over shop');
  end if;

  -- Cancel only unvisited sub_orders (handed_over sub_orders remain permanently handed_over)
  update public.order_items oi
  set
    accepted_qty = coalesce(oi.accepted_qty, 0),
    packed_qty = coalesce(oi.packed_qty, 0),
    handed_over_qty = coalesce(oi.handed_over_qty, 0),
    delivered_qty = 0,
    refunded_qty = oi.ordered_qty
  where oi.order_id = v_order.id;

  update public.sub_orders
  set
    status = 'cancelled',
    failure_reason = 'driver_failed_mid_route',
    driver_first_name = null,
    driver_milestone_label = null,
    updated_at = now()
  where order_id = v_order.id and status in ('accepted', 'ready_for_pickup');

  delete from public.sub_order_pickup_pins
  where sub_order_id in (select id from public.sub_orders where order_id = v_order.id);
  delete from public.order_delivery_pins where order_id = v_order.id;

  update public.orders
  set
    status = 'delivery_failed',
    failure_reason = p_reason,
    driver_contact_phone = null,
    driver_milestone = null,
    updated_at = now()
  where id = v_order.id;

  select coalesce(sum(amount_paise), 0)::integer into v_already_refunded
  from public.customer_refund_entries
  where order_id = v_order.id;

  v_refund_total := greatest(v_order.captured_paise - v_already_refunded, 0);

  if v_refund_total > 0 and v_order.razorpay_payment_id is not null then
    perform private.enqueue_refund(
      v_order.id,
      null,
      null,
      v_order.customer_id,
      v_order.razorpay_payment_id,
      v_refund_total,
      not v_order.delivery_fee_refunded,
      p_reason,
      'mid_route_fail:' || v_order.id::text
    );
  end if;

  -- Platform loss equals sum of handed-over gross value (shops keep 95% net + 5% platform fee; driver earns ₹0)
  select coalesce(sum(sle.gross_handed_over_paise), 0)::integer
  into v_gross_handed
  from public.shop_ledger_entries sle
  where sle.order_id = v_order.id;

  if v_gross_handed > 0 then
    insert into public.platform_loss_entries (
      order_id, driver_id, amount_paise, reason
    )
    values (
      v_order.id, v_order.driver_id, v_gross_handed, p_reason
    );
  end if;

  insert into private.ops_audit_flags (flag_type, order_id, driver_id, details)
  values (
    'driver_mid_route_custody',
    v_order.id,
    v_order.driver_id,
    jsonb_build_object('reason', p_reason, 'gross_handed_paise', v_gross_handed)
  );

  insert into private.order_events (order_id, actor_id, actor_role, event_type, payload)
  values (
    v_order.id, p_actor_id, p_actor_role, 'delivery_failed_mid_route',
    jsonb_build_object('reason', p_reason, 'refund_paise', v_refund_total, 'platform_loss_paise', v_gross_handed)
  );

  perform private.sync_driver_views(v_order.id);

  return jsonb_build_object(
    'ok', true,
    'order_id', v_order.id,
    'status', 'delivery_failed',
    'refund_paise', v_refund_total
  );
end;
$$;

-- Shared helper for shop_unavailable_at_pickup & handoff_dispute at pickup
create or replace function private.cancel_sub_order_at_pickup(
  p_sub_order_id uuid,
  p_driver_id uuid,
  p_reason text,
  p_parent_zero_reason text,
  p_note text,
  p_close_shop boolean
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_sub public.sub_orders%rowtype;
  v_order public.orders%rowtype;
  v_slice_refund integer := 0;
  v_surviving integer;
  v_handed integer;
  v_already_refunded integer;
  v_refund_total integer;
  v_includes_delivery boolean := false;
begin
  select * into v_sub from public.sub_orders where id = p_sub_order_id;
  if not found then
    perform private.raise_http_error(404, 'SUB_ORDER_NOT_FOUND', 'Sub-order not found');
  end if;

  select * into v_order from public.orders where id = v_sub.order_id for update;
  select * into v_sub from public.sub_orders where id = p_sub_order_id for update;
  perform 1 from public.sub_orders where order_id = v_order.id and id <> p_sub_order_id order by id for update;

  if v_order.driver_id <> p_driver_id or v_order.status <> 'driver_assigned' then
    perform private.raise_http_error(409, 'INVALID_ORDER_STATE', 'Order is not actively assigned to you');
  end if;

  if v_sub.status not in ('accepted', 'ready_for_pickup') then
    perform private.raise_http_error(409, 'INVALID_SUB_ORDER_STATE', 'Stop is no longer awaiting pickup');
  end if;

  if p_reason = 'shop_unavailable_at_pickup' then
    if v_sub.arrived_at is null or now() < (v_sub.arrived_at + interval '10 minutes') then
      perform private.raise_http_error(
        409,
        'WAIT_TIMER_ACTIVE',
        'You must wait 10 minutes after arrival before reporting the shop unavailable'
      );
    end if;
  end if;

  -- Compute uncollected slice refund
  select coalesce(
    sum(coalesce(oi.packed_qty, oi.accepted_qty, oi.ordered_qty) * oi.unit_price_at_checkout),
    0
  )::integer
  into v_slice_refund
  from public.order_items oi
  where oi.sub_order_id = v_sub.id;

  update public.order_items
  set
    packed_qty = coalesce(packed_qty, 0),
    handed_over_qty = 0,
    delivered_qty = 0,
    refunded_qty = ordered_qty
  where sub_order_id = v_sub.id;

  update public.sub_orders
  set
    status = 'cancelled',
    failure_reason = p_reason,
    driver_first_name = null,
    driver_milestone_label = null,
    updated_at = now()
  where id = v_sub.id;

  delete from public.sub_order_pickup_pins where sub_order_id = v_sub.id;

  if p_close_shop then
    update public.shops set is_open = false where id = v_sub.shop_id;
  end if;

  select
    count(*) filter (where status in ('accepted', 'ready_for_pickup', 'handed_over'))::integer,
    count(*) filter (where status = 'handed_over')::integer
  into v_surviving, v_handed
  from public.sub_orders
  where order_id = v_order.id;

  if v_surviving = 0 then
    -- Zero surviving items across order -> cancel parent + refund remaining including ₹50 delivery fee
    select coalesce(sum(amount_paise), 0)::integer into v_already_refunded
    from public.customer_refund_entries
    where order_id = v_order.id;

    v_refund_total := greatest(v_order.captured_paise - v_already_refunded, 0);
    v_includes_delivery := not v_order.delivery_fee_refunded;

    update public.orders
    set
      status = 'cancelled',
      failure_reason = p_parent_zero_reason,
      driver_contact_phone = null,
      driver_milestone = null,
      updated_at = now()
    where id = v_order.id;
  else
    v_refund_total := v_slice_refund;
    if v_surviving = v_handed then
      -- All other participating shops are already handed_over -> advance to out_for_delivery
      update public.orders
      set
        status = 'out_for_delivery',
        driver_milestone = 'out_for_delivery',
        last_driver_activity_at = now(),
        updated_at = now()
      where id = v_order.id;

      insert into public.order_delivery_pins (order_id, customer_id, delivery_pin)
      values (v_order.id, v_order.customer_id, private.generate_pin4())
      on conflict (order_id) do nothing;
    else
      update public.orders
      set last_driver_activity_at = now(), updated_at = now()
      where id = v_order.id;
    end if;
  end if;

  if v_refund_total > 0 and v_order.razorpay_payment_id is not null then
    perform private.enqueue_refund(
      v_order.id,
      v_sub.id,
      null,
      v_order.customer_id,
      v_order.razorpay_payment_id,
      v_refund_total,
      v_includes_delivery,
      p_reason,
      'pickup_cancel:' || v_sub.id::text || ':' || p_reason
    );
  end if;

  insert into private.order_events (order_id, sub_order_id, actor_id, actor_role, event_type, payload)
  values (
    v_order.id, v_sub.id, p_driver_id, 'driver', p_reason,
    jsonb_build_object('note', p_note, 'refund_paise', v_refund_total, 'surviving_stops', v_surviving)
  );

  perform private.sync_driver_views(v_order.id);

  return jsonb_build_object(
    'ok', true,
    'sub_order_id', v_sub.id,
    'order_cancelled', (v_surviving = 0),
    'out_for_delivery', (v_surviving > 0 and v_surviving = v_handed),
    'refund_paise', v_refund_total
  );
end;
$$;

revoke execute on all functions in schema private from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 2. Shop RPCs
-- -----------------------------------------------------------------------------

create or replace function public.shop_toggle_open(p_is_open boolean)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_shop_id uuid;
begin
  if v_uid is null then
    perform private.raise_http_error(401, 'UNAUTHORIZED', 'Authentication required');
  end if;

  update public.shops
  set is_open = p_is_open
  where owner_id = v_uid
  returning id into v_shop_id;

  if v_shop_id is null then
    perform private.raise_http_error(403, 'FORBIDDEN', 'Shop account required');
  end if;

  return jsonb_build_object('ok', true, 'shop_id', v_shop_id, 'is_open', p_is_open);
end;
$$;
grant execute on function public.shop_toggle_open(boolean) to authenticated;

create or replace function public.shop_update_item_stock(
  p_catalog_item_id uuid,
  p_stock_qty integer
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_shop_id uuid;
begin
  if v_uid is null then
    perform private.raise_http_error(401, 'UNAUTHORIZED', 'Authentication required');
  end if;
  if p_stock_qty < 0 then
    perform private.raise_http_error(400, 'INVALID_STOCK', 'Stock cannot be negative');
  end if;

  select id into v_shop_id from public.shops where owner_id = v_uid;
  if v_shop_id is null then
    perform private.raise_http_error(403, 'FORBIDDEN', 'Shop account required');
  end if;

  update public.catalog_items
  set stock_qty = p_stock_qty, updated_at = now()
  where id = p_catalog_item_id and shop_id = v_shop_id;

  if not found then
    perform private.raise_http_error(404, 'ITEM_NOT_FOUND', 'Catalog item not found for this shop');
  end if;

  return jsonb_build_object('ok', true, 'catalog_item_id', p_catalog_item_id, 'stock_qty', p_stock_qty);
end;
$$;
grant execute on function public.shop_update_item_stock(uuid, integer) to authenticated;

-- Shop accepts (full or partial) or rejects a pending_shop sub-order
create or replace function public.shop_respond_sub_order(
  p_sub_order_id uuid,
  p_action text, -- 'accept' | 'reject'
  p_item_quantities jsonb default null, -- [{ "order_item_id": uuid, "accepted_qty": int }]
  p_reason text default null,
  p_request_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_cached jsonb;
  v_shop_id uuid;
  v_sub public.sub_orders%rowtype;
  v_order public.orders%rowtype;
  v_item record;
  v_new_qty integer;
  v_total_accepted integer := 0;
  v_shortfall_paise integer := 0;
  v_pending_count integer;
  v_surviving_count integer;
  v_res jsonb;
begin
  if v_uid is null then
    perform private.raise_http_error(401, 'UNAUTHORIZED', 'Authentication required');
  end if;

  if p_request_id is not null then
    v_cached := private.get_idempotent_response(p_request_id, v_uid, 'shop_respond_sub_order');
    if v_cached is not null then
      return v_cached;
    end if;
  end if;

  select id into v_shop_id from public.shops where owner_id = v_uid;
  if v_shop_id is null then
    perform private.raise_http_error(403, 'FORBIDDEN', 'Shop account required');
  end if;

  select * into v_sub from public.sub_orders where id = p_sub_order_id;
  if not found or v_sub.shop_id <> v_shop_id then
    perform private.raise_http_error(404, 'SUB_ORDER_NOT_FOUND', 'Sub-order not found');
  end if;

  -- Canonical lock order: orders -> sub_orders -> order_items
  select * into v_order from public.orders where id = v_sub.order_id for update;
  select * into v_sub from public.sub_orders where id = p_sub_order_id for update;
  perform 1 from public.sub_orders where order_id = v_order.id and id <> p_sub_order_id order by id for update;

  if v_sub.status <> 'pending_shop' or v_order.status not in ('awaiting_shops', 'preparing') then
    perform private.raise_http_error(
      409,
      'SUB_ORDER_NOT_PENDING',
      'Sub-order is no longer awaiting shop response',
      jsonb_build_object('current_status', v_sub.status, 'order_status', v_order.status)
    );
  end if;

  if v_sub.accept_deadline_at is not null and now() > v_sub.accept_deadline_at then
    perform private.raise_http_error(409, 'ACCEPTANCE_WINDOW_EXPIRED', 'Acceptance window expired');
  end if;

  if p_action = 'reject' then
    v_res := private.reject_sub_order_internal(
      v_order,
      v_sub,
      coalesce(nullif(trim(p_reason), ''), 'shop_rejected'),
      true, -- restore stock for rejected pending_shop
      v_uid,
      'shop'
    );
    if p_request_id is not null then
      perform private.save_idempotent_response(p_request_id, v_uid, 'shop_respond_sub_order', v_res);
    end if;
    return v_res;
  end if;

  if p_action <> 'accept' then
    perform private.raise_http_error(400, 'INVALID_ACTION', 'Action must be accept or reject');
  end if;

  -- Lock order_items in sorted id order
  for v_item in
    select * from public.order_items where sub_order_id = v_sub.id order by id for update
  loop
    v_new_qty := v_item.ordered_qty;

    if p_item_quantities is not null then
      select (x->>'accepted_qty')::integer into v_new_qty
      from jsonb_array_elements(p_item_quantities) x
      where (x->>'order_item_id')::uuid = v_item.id;

      if not found or v_new_qty is null then
        v_new_qty := v_item.ordered_qty;
      end if;
    end if;

    if v_new_qty < 0 or v_new_qty > v_item.ordered_qty then
      perform private.raise_http_error(400, 'INVALID_ACCEPTED_QTY', 'Accepted quantity must be between 0 and ordered_qty');
    end if;

    v_total_accepted := v_total_accepted + v_new_qty;
  end loop;

  -- Zero-total rule -> auto-reject
  if v_total_accepted = 0 then
    v_res := private.reject_sub_order_internal(
      v_order,
      v_sub,
      coalesce(nullif(trim(p_reason), ''), 'out_of_stock'),
      true,
      v_uid,
      'shop'
    );
    if p_request_id is not null then
      perform private.save_idempotent_response(p_request_id, v_uid, 'shop_respond_sub_order', v_res);
    end if;
    return v_res;
  end if;

  -- Apply accepted quantities, restore stock for shorted units, compute shortfall refund
  for v_item in
    select * from public.order_items where sub_order_id = v_sub.id order by id
  loop
    v_new_qty := v_item.ordered_qty;
    if p_item_quantities is not null then
      select (x->>'accepted_qty')::integer into v_new_qty
      from jsonb_array_elements(p_item_quantities) x
      where (x->>'order_item_id')::uuid = v_item.id;
      if not found or v_new_qty is null then
        v_new_qty := v_item.ordered_qty;
      end if;
    end if;

    if v_new_qty < v_item.ordered_qty then
      perform 1 from public.catalog_items where id = v_item.catalog_item_id for update;
      update public.catalog_items
      set stock_qty = stock_qty + (v_item.ordered_qty - v_new_qty), updated_at = now()
      where id = v_item.catalog_item_id;

      v_shortfall_paise := v_shortfall_paise + ((v_item.ordered_qty - v_new_qty) * v_item.unit_price_at_checkout);
    end if;

    update public.order_items
    set
      accepted_qty = v_new_qty,
      refunded_qty = ordered_qty - v_new_qty
    where id = v_item.id;
  end loop;

  update public.sub_orders
  set
    status = 'accepted',
    accepted_at = now(),
    prep_target_at = now() + interval '20 minutes',
    updated_at = now()
  where id = v_sub.id;

  if v_order.status = 'awaiting_shops' then
    update public.orders
    set status = 'preparing', updated_at = now()
    where id = v_order.id;
  end if;

  if v_shortfall_paise > 0 and v_order.razorpay_payment_id is not null then
    perform private.enqueue_refund(
      v_order.id,
      v_sub.id,
      null,
      v_order.customer_id,
      v_order.razorpay_payment_id,
      v_shortfall_paise,
      false,
      'shop_short_fulfill_accept',
      'accept_short:' || v_sub.id::text
    );
  end if;

  -- Publish to driver feed if zero pending_shop remain
  select
    count(*) filter (where status = 'pending_shop')::integer,
    count(*) filter (where status in ('accepted', 'ready_for_pickup', 'handed_over'))::integer
  into v_pending_count, v_surviving_count
  from public.sub_orders
  where order_id = v_order.id;

  if v_pending_count = 0 and v_surviving_count > 0 then
    update public.orders
    set
      initial_dispatch_at = coalesce(initial_dispatch_at, now()),
      driver_assign_deadline_at = coalesce(driver_assign_deadline_at, now() + interval '30 minutes'),
      driver_escape_hatch_at = coalesce(driver_escape_hatch_at, now() + interval '15 minutes'),
      updated_at = now()
    where id = v_order.id;
  end if;

  insert into private.order_events (order_id, sub_order_id, actor_id, actor_role, event_type, payload)
  values (
    v_order.id, v_sub.id, v_uid, 'shop', 'sub_order_accepted',
    jsonb_build_object('shortfall_refund_paise', v_shortfall_paise)
  );

  perform private.sync_driver_views(v_order.id);

  v_cached := jsonb_build_object(
    'ok', true,
    'sub_order_id', v_sub.id,
    'status', 'accepted',
    'shortfall_refund_paise', v_shortfall_paise
  );

  if p_request_id is not null then
    perform private.save_idempotent_response(p_request_id, v_uid, 'shop_respond_sub_order', v_cached);
  end if;

  return v_cached;
end;
$$;
grant execute on function public.shop_respond_sub_order(uuid, text, jsonb, text, uuid) to authenticated;

-- Shop packs items / marks ready_for_pickup / lowers packed_qty (including at pickup mismatch)
create or replace function public.shop_mark_ready_or_update_packed(
  p_sub_order_id uuid,
  p_item_quantities jsonb default null, -- [{ "order_item_id": uuid, "packed_qty": int }]
  p_mark_ready boolean default true,
  p_request_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_cached jsonb;
  v_shop_id uuid;
  v_sub public.sub_orders%rowtype;
  v_order public.orders%rowtype;
  v_item record;
  v_new_qty integer;
  v_prev_qty integer;
  v_total_packed integer := 0;
  v_shortfall_paise integer := 0;
  v_new_version integer;
  v_pin char(4);
  v_res jsonb;
begin
  if v_uid is null then
    perform private.raise_http_error(401, 'UNAUTHORIZED', 'Authentication required');
  end if;

  if p_request_id is not null then
    v_cached := private.get_idempotent_response(p_request_id, v_uid, 'shop_mark_ready_or_update_packed');
    if v_cached is not null then
      return v_cached;
    end if;
  end if;

  select id into v_shop_id from public.shops where owner_id = v_uid;
  if v_shop_id is null then
    perform private.raise_http_error(403, 'FORBIDDEN', 'Shop account required');
  end if;

  select * into v_sub from public.sub_orders where id = p_sub_order_id;
  if not found or v_sub.shop_id <> v_shop_id then
    perform private.raise_http_error(404, 'SUB_ORDER_NOT_FOUND', 'Sub-order not found');
  end if;

  select * into v_order from public.orders where id = v_sub.order_id for update;
  select * into v_sub from public.sub_orders where id = p_sub_order_id for update;
  perform 1 from public.sub_orders where order_id = v_order.id and id <> p_sub_order_id order by id for update;

  if v_sub.status not in ('accepted', 'ready_for_pickup') then
    perform private.raise_http_error(
      409,
      'INVALID_SUB_ORDER_STATE',
      'Sub-order cannot be packed or edited in status: ' || v_sub.status
    );
  end if;

  for v_item in
    select * from public.order_items where sub_order_id = v_sub.id order by id for update
  loop
    v_prev_qty := coalesce(v_item.packed_qty, v_item.accepted_qty);
    v_new_qty := v_prev_qty;

    if p_item_quantities is not null then
      select (x->>'packed_qty')::integer into v_new_qty
      from jsonb_array_elements(p_item_quantities) x
      where (x->>'order_item_id')::uuid = v_item.id;
      if not found or v_new_qty is null then
        v_new_qty := v_prev_qty;
      end if;
    end if;

    if v_new_qty < 0 or v_new_qty > v_prev_qty then
      perform private.raise_http_error(
        400,
        'INVALID_PACKED_QTY',
        'packed_qty can only stay the same or decrease (0 <= packed_qty <= current qty)'
      );
    end if;

    v_total_packed := v_total_packed + v_new_qty;
  end loop;

  -- Edge case: total packed drops to 0 -> delegate atomically to reject_sub_order_internal
  if v_total_packed = 0 then
    v_res := private.reject_sub_order_internal(
      v_order,
      v_sub,
      'unfulfilled_during_packing',
      false, -- post-acceptance: do NOT auto-increment stock
      v_uid,
      'shop'
    );
    if p_request_id is not null then
      perform private.save_idempotent_response(p_request_id, v_uid, 'shop_mark_ready_or_update_packed', v_res);
    end if;
    return v_res;
  end if;

  -- Apply packed reductions and calculate partial refund
  for v_item in
    select * from public.order_items where sub_order_id = v_sub.id order by id
  loop
    v_prev_qty := coalesce(v_item.packed_qty, v_item.accepted_qty);
    v_new_qty := v_prev_qty;
    if p_item_quantities is not null then
      select (x->>'packed_qty')::integer into v_new_qty
      from jsonb_array_elements(p_item_quantities) x
      where (x->>'order_item_id')::uuid = v_item.id;
      if not found or v_new_qty is null then
        v_new_qty := v_prev_qty;
      end if;
    end if;

    if v_new_qty < v_prev_qty then
      v_shortfall_paise := v_shortfall_paise + ((v_prev_qty - v_new_qty) * v_item.unit_price_at_checkout);
    end if;

    update public.order_items
    set
      packed_qty = v_new_qty,
      refunded_qty = ordered_qty - v_new_qty
    where id = v_item.id;
  end loop;

  v_new_version := v_sub.manifest_version + 1;

  update public.sub_orders
  set
    status = case when p_mark_ready then 'ready_for_pickup' else status end,
    manifest_version = v_new_version,
    handoff_mismatch_flagged = false,
    handoff_mismatch_note = null,
    ready_at = case when p_mark_ready then coalesce(ready_at, now()) else ready_at end,
    updated_at = now()
  where id = v_sub.id;

  if p_mark_ready or v_sub.status = 'ready_for_pickup' then
    v_pin := private.generate_pin4();
    insert into public.sub_order_pickup_pins (sub_order_id, shop_id, pickup_pin, manifest_version)
    values (v_sub.id, v_sub.shop_id, v_pin, v_new_version)
    on conflict (sub_order_id) do update set
      pickup_pin = excluded.pickup_pin,
      manifest_version = excluded.manifest_version,
      created_at = now();
  end if;

  if v_shortfall_paise > 0 and v_order.razorpay_payment_id is not null then
    perform private.enqueue_refund(
      v_order.id,
      v_sub.id,
      null,
      v_order.customer_id,
      v_order.razorpay_payment_id,
      v_shortfall_paise,
      false,
      'shop_short_fulfill_pack',
      'pack_short:' || v_sub.id::text || ':v' || v_new_version::text
    );
  end if;

  insert into private.order_events (order_id, sub_order_id, actor_id, actor_role, event_type, payload)
  values (
    v_order.id, v_sub.id, v_uid, 'shop', 'sub_order_packed_updated',
    jsonb_build_object('manifest_version', v_new_version, 'shortfall_refund_paise', v_shortfall_paise)
  );

  perform private.sync_driver_views(v_order.id);

  v_cached := jsonb_build_object(
    'ok', true,
    'sub_order_id', v_sub.id,
    'status', case when p_mark_ready then 'ready_for_pickup' else v_sub.status end,
    'manifest_version', v_new_version,
    'shortfall_refund_paise', v_shortfall_paise
  );

  if p_request_id is not null then
    perform private.save_idempotent_response(p_request_id, v_uid, 'shop_mark_ready_or_update_packed', v_cached);
  end if;

  return v_cached;
end;
$$;
grant execute on function public.shop_mark_ready_or_update_packed(uuid, jsonb, boolean, uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- 3. Driver RPCs
-- -----------------------------------------------------------------------------

create or replace function public.driver_toggle_online(p_is_online boolean)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
begin
  if v_uid is null then
    perform private.raise_http_error(401, 'UNAUTHORIZED', 'Authentication required');
  end if;

  update public.drivers
  set is_online = p_is_online, updated_at = now()
  where user_id = v_uid;

  if not found then
    perform private.raise_http_error(403, 'FORBIDDEN', 'Driver profile required');
  end if;

  return jsonb_build_object('ok', true, 'is_online', p_is_online);
end;
$$;
grant execute on function public.driver_toggle_online(boolean) to authenticated;

create or replace function public.driver_claim_job(
  p_order_id uuid,
  p_request_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_cached jsonb;
  v_driver record;
  v_order public.orders%rowtype;
  v_pending_count integer;
  v_surviving_count integer;
begin
  if v_uid is null then
    perform private.raise_http_error(401, 'UNAUTHORIZED', 'Authentication required');
  end if;

  v_cached := private.get_idempotent_response(p_request_id, v_uid, 'driver_claim_job');
  if v_cached is not null then
    return v_cached;
  end if;

  select d.user_id, d.is_online, p.first_name, p.phone
  into v_driver
  from public.drivers d
  join public.profiles p on p.id = d.user_id
  where d.user_id = v_uid;

  if not found then
    perform private.raise_http_error(403, 'FORBIDDEN', 'Driver account required');
  end if;

  if not v_driver.is_online then
    perform private.raise_http_error(409, 'DRIVER_OFFLINE', 'Switch online before claiming a delivery job');
  end if;

  if exists (
    select 1 from public.orders
    where driver_id = v_uid and status in ('driver_assigned', 'out_for_delivery')
  ) then
    perform private.raise_http_error(409, 'ACTIVE_DELIVERY_EXISTS', 'Complete or release your active job first');
  end if;

  select * into v_order from public.orders where id = p_order_id for update;
  if not found then
    perform private.raise_http_error(404, 'ORDER_NOT_FOUND', 'Order not found');
  end if;

  perform 1 from public.sub_orders where order_id = v_order.id order by id for update;

  if v_order.driver_id is not null or v_order.status <> 'preparing' then
    perform private.raise_http_error(
      409,
      'JOB_ALREADY_CLAIMED',
      'Job already claimed or no longer available',
      jsonb_build_object('current_status', v_order.status)
    );
  end if;

  if v_uid = any(v_order.excluded_driver_ids) then
    perform private.raise_http_error(409, 'DRIVER_EXCLUDED', 'You cannot reclaim a job you previously released');
  end if;

  if v_order.driver_assign_deadline_at is not null and now() > v_order.driver_assign_deadline_at then
    perform private.raise_http_error(409, 'DISPATCH_WINDOW_EXPIRED', 'Job dispatch window has expired');
  end if;

  select
    count(*) filter (where status = 'pending_shop')::integer,
    count(*) filter (where status in ('accepted', 'ready_for_pickup'))::integer
  into v_pending_count, v_surviving_count
  from public.sub_orders
  where order_id = v_order.id;

  if v_pending_count > 0 or v_surviving_count = 0 then
    perform private.raise_http_error(409, 'JOB_NOT_READY_FOR_DISPATCH', 'Not all shops have responded yet');
  end if;

  update public.orders
  set
    driver_id = v_uid,
    status = 'driver_assigned',
    driver_first_name = v_driver.first_name,
    driver_contact_phone = v_driver.phone,
    driver_milestone = 'heading_to_shops',
    driver_claimed_at = now(),
    last_driver_activity_at = now(),
    updated_at = now()
  where id = v_order.id;

  update public.sub_orders
  set
    driver_first_name = v_driver.first_name,
    driver_milestone_label = 'Heading to Shop',
    updated_at = now()
  where order_id = v_order.id and status in ('accepted', 'ready_for_pickup');

  insert into private.order_events (order_id, actor_id, actor_role, event_type)
  values (v_order.id, v_uid, 'driver', 'driver_claimed_job');

  perform private.sync_driver_views(v_order.id);

  v_cached := jsonb_build_object('ok', true, 'order_id', v_order.id, 'status', 'driver_assigned');
  perform private.save_idempotent_response(p_request_id, v_uid, 'driver_claim_job', v_cached);
  return v_cached;
end;
$$;
grant execute on function public.driver_claim_job(uuid, uuid) to authenticated;

create or replace function public.driver_arrive_at_shop(
  p_sub_order_id uuid,
  p_request_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_cached jsonb;
  v_sub public.sub_orders%rowtype;
  v_order public.orders%rowtype;
begin
  if v_uid is null then
    perform private.raise_http_error(401, 'UNAUTHORIZED', 'Authentication required');
  end if;

  v_cached := private.get_idempotent_response(p_request_id, v_uid, 'driver_arrive_at_shop');
  if v_cached is not null then
    return v_cached;
  end if;

  select * into v_sub from public.sub_orders where id = p_sub_order_id;
  if not found then
    perform private.raise_http_error(404, 'SUB_ORDER_NOT_FOUND', 'Stop not found');
  end if;

  select * into v_order from public.orders where id = v_sub.order_id for update;
  select * into v_sub from public.sub_orders where id = p_sub_order_id for update;

  if v_order.driver_id <> v_uid or v_order.status <> 'driver_assigned' or v_sub.status not in ('accepted', 'ready_for_pickup') then
    perform private.raise_http_error(409, 'INVALID_STATE', 'Cannot mark arrival for this stop');
  end if;

  update public.sub_orders
  set
    arrived_at = coalesce(arrived_at, now()),
    driver_milestone_label = 'Arrived at Shop',
    updated_at = now()
  where id = v_sub.id;

  update public.orders
  set
    driver_milestone = 'arrived_at_shop',
    last_driver_activity_at = now(),
    updated_at = now()
  where id = v_order.id;

  insert into private.order_events (order_id, sub_order_id, actor_id, actor_role, event_type)
  values (v_order.id, v_sub.id, v_uid, 'driver', 'driver_arrived_at_shop');

  perform private.sync_driver_views(v_order.id);

  v_cached := jsonb_build_object('ok', true, 'sub_order_id', v_sub.id);
  perform private.save_idempotent_response(p_request_id, v_uid, 'driver_arrive_at_shop', v_cached);
  return v_cached;
end;
$$;
grant execute on function public.driver_arrive_at_shop(uuid, uuid) to authenticated;

create or replace function public.driver_flag_handoff_mismatch(
  p_sub_order_id uuid,
  p_note text,
  p_request_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_cached jsonb;
  v_sub public.sub_orders%rowtype;
  v_order public.orders%rowtype;
begin
  if v_uid is null then
    perform private.raise_http_error(401, 'UNAUTHORIZED', 'Authentication required');
  end if;

  v_cached := private.get_idempotent_response(p_request_id, v_uid, 'driver_flag_handoff_mismatch');
  if v_cached is not null then
    return v_cached;
  end if;

  select * into v_sub from public.sub_orders where id = p_sub_order_id;
  if not found then
    perform private.raise_http_error(404, 'SUB_ORDER_NOT_FOUND', 'Stop not found');
  end if;

  select * into v_order from public.orders where id = v_sub.order_id for update;
  select * into v_sub from public.sub_orders where id = p_sub_order_id for update;

  if v_order.driver_id <> v_uid or v_order.status <> 'driver_assigned' or v_sub.status <> 'ready_for_pickup' then
    perform private.raise_http_error(409, 'INVALID_STATE', 'Mismatch can only be flagged on a ready stop');
  end if;

  update public.sub_orders
  set
    handoff_mismatch_flagged = true,
    handoff_mismatch_note = coalesce(nullif(trim(p_note), ''), 'Physical items do not match manifest'),
    updated_at = now()
  where id = v_sub.id;

  update public.orders
  set last_driver_activity_at = now(), updated_at = now()
  where id = v_order.id;

  insert into private.order_events (order_id, sub_order_id, actor_id, actor_role, event_type, payload)
  values (v_order.id, v_sub.id, v_uid, 'driver', 'handoff_mismatch_flagged', jsonb_build_object('note', p_note));

  perform private.sync_driver_views(v_order.id);

  v_cached := jsonb_build_object('ok', true, 'sub_order_id', v_sub.id, 'handoff_mismatch_flagged', true);
  perform private.save_idempotent_response(p_request_id, v_uid, 'driver_flag_handoff_mismatch', v_cached);
  return v_cached;
end;
$$;
grant execute on function public.driver_flag_handoff_mismatch(uuid, text, uuid) to authenticated;

-- Atomic two-party handoff via version-locked 4-digit shop pickup PIN
create or replace function public.driver_confirm_pickup_pin(
  p_sub_order_id uuid,
  p_pickup_pin text,
  p_expected_manifest_version integer,
  p_request_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_cached jsonb;
  v_sub public.sub_orders%rowtype;
  v_order public.orders%rowtype;
  v_pin_row public.sub_order_pickup_pins%rowtype;
  v_gross integer := 0;
  v_platform_fee integer := 0;
  v_shop_net integer := 0;
  v_remaining_open integer;
begin
  if v_uid is null then
    perform private.raise_http_error(401, 'UNAUTHORIZED', 'Authentication required');
  end if;

  v_cached := private.get_idempotent_response(p_request_id, v_uid, 'driver_confirm_pickup_pin');
  if v_cached is not null then
    return v_cached;
  end if;

  select * into v_sub from public.sub_orders where id = p_sub_order_id;
  if not found then
    perform private.raise_http_error(404, 'SUB_ORDER_NOT_FOUND', 'Stop not found');
  end if;

  -- Canonical lock order: orders -> sub_orders -> order_items
  select * into v_order from public.orders where id = v_sub.order_id for update;
  select * into v_sub from public.sub_orders where id = p_sub_order_id for update;
  perform 1 from public.sub_orders where order_id = v_order.id and id <> p_sub_order_id order by id for update;
  perform 1 from public.order_items where sub_order_id = v_sub.id order by id for update;

  if v_order.driver_id <> v_uid or v_order.status <> 'driver_assigned' then
    perform private.raise_http_error(409, 'INVALID_ORDER_STATE', 'Order is not actively assigned to you');
  end if;

  if v_sub.status <> 'ready_for_pickup' then
    perform private.raise_http_error(409, 'SUB_ORDER_NOT_READY', 'Shop has not marked this sub-order ready_for_pickup');
  end if;

  if v_sub.manifest_version <> p_expected_manifest_version then
    perform private.raise_http_error(
      409,
      'MANIFEST_VERSION_STALE',
      'Shop updated packed quantities; refresh and verify the updated list before submitting PIN',
      jsonb_build_object('current_manifest_version', v_sub.manifest_version)
    );
  end if;

  select * into v_pin_row from public.sub_order_pickup_pins where sub_order_id = v_sub.id;
  if not found or v_pin_row.manifest_version <> v_sub.manifest_version or v_pin_row.pickup_pin <> trim(p_pickup_pin) then
    perform private.raise_http_error(409, 'INVALID_PICKUP_PIN', 'Invalid 4-digit shop pickup PIN');
  end if;

  -- Lock handed_over_qty = packed_qty
  update public.order_items
  set handed_over_qty = packed_qty
  where sub_order_id = v_sub.id;

  select coalesce(sum(handed_over_qty * unit_price_at_checkout), 0)::integer
  into v_gross
  from public.order_items
  where sub_order_id = v_sub.id;

  v_platform_fee := round((v_gross::numeric * 5.0) / 100.0)::integer;
  v_shop_net := v_gross - v_platform_fee;

  insert into public.shop_ledger_entries (
    order_id, sub_order_id, shop_id, gross_handed_over_paise, platform_fee_paise, shop_net_owed_paise
  )
  values (
    v_order.id, v_sub.id, v_sub.shop_id, v_gross, v_platform_fee, v_shop_net
  );

  update public.sub_orders
  set
    status = 'handed_over',
    handed_over_at = now(),
    driver_first_name = null,
    driver_milestone_label = null,
    handoff_mismatch_flagged = false,
    updated_at = now()
  where id = v_sub.id;

  delete from public.sub_order_pickup_pins where sub_order_id = v_sub.id;

  -- Check if all participating sub-orders are now handed_over -> out_for_delivery
  select count(*)::integer into v_remaining_open
  from public.sub_orders
  where order_id = v_order.id and status in ('accepted', 'ready_for_pickup');

  if v_remaining_open = 0 then
    update public.orders
    set
      status = 'out_for_delivery',
      driver_milestone = 'out_for_delivery',
      last_driver_activity_at = now(),
      updated_at = now()
    where id = v_order.id;

    insert into public.order_delivery_pins (order_id, customer_id, delivery_pin)
    values (v_order.id, v_order.customer_id, private.generate_pin4())
    on conflict (order_id) do nothing;
  else
    update public.orders
    set last_driver_activity_at = now(), updated_at = now()
    where id = v_order.id;
  end if;

  insert into private.order_events (order_id, sub_order_id, actor_id, actor_role, event_type, payload)
  values (
    v_order.id, v_sub.id, v_uid, 'driver', 'sub_order_handed_over',
    jsonb_build_object('gross_paise', v_gross, 'platform_fee_paise', v_platform_fee, 'shop_net_owed_paise', v_shop_net)
  );

  perform private.sync_driver_views(v_order.id);

  v_cached := jsonb_build_object(
    'ok', true,
    'sub_order_id', v_sub.id,
    'status', 'handed_over',
    'out_for_delivery', (v_remaining_open = 0)
  );
  perform private.save_idempotent_response(p_request_id, v_uid, 'driver_confirm_pickup_pin', v_cached);
  return v_cached;
end;
$$;
grant execute on function public.driver_confirm_pickup_pin(uuid, text, integer, uuid) to authenticated;

create or replace function public.driver_report_shop_unavailable(
  p_sub_order_id uuid,
  p_request_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_cached jsonb;
begin
  if v_uid is null then
    perform private.raise_http_error(401, 'UNAUTHORIZED', 'Authentication required');
  end if;
  v_cached := private.get_idempotent_response(p_request_id, v_uid, 'driver_report_shop_unavailable');
  if v_cached is not null then
    return v_cached;
  end if;

  v_cached := private.cancel_sub_order_at_pickup(
    p_sub_order_id,
    v_uid,
    'shop_unavailable_at_pickup',
    'all_shops_unavailable',
    'Shop closed or unresponsive for 10+ minutes at pickup',
    true
  );
  perform private.save_idempotent_response(p_request_id, v_uid, 'driver_report_shop_unavailable', v_cached);
  return v_cached;
end;
$$;
grant execute on function public.driver_report_shop_unavailable(uuid, uuid) to authenticated;

create or replace function public.driver_abort_handoff_dispute(
  p_sub_order_id uuid,
  p_note text,
  p_request_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_cached jsonb;
begin
  if v_uid is null then
    perform private.raise_http_error(401, 'UNAUTHORIZED', 'Authentication required');
  end if;
  if nullif(trim(coalesce(p_note, '')), '') is null then
    perform private.raise_http_error(400, 'NOTE_REQUIRED', 'Please enter a short dispute note');
  end if;

  v_cached := private.get_idempotent_response(p_request_id, v_uid, 'driver_abort_handoff_dispute');
  if v_cached is not null then
    return v_cached;
  end if;

  v_cached := private.cancel_sub_order_at_pickup(
    p_sub_order_id,
    v_uid,
    'handoff_dispute',
    'handoff_dispute',
    trim(p_note),
    false
  );
  perform private.save_idempotent_response(p_request_id, v_uid, 'driver_abort_handoff_dispute', v_cached);
  return v_cached;
end;
$$;
grant execute on function public.driver_abort_handoff_dispute(uuid, text, uuid) to authenticated;

create or replace function public.driver_unassign_pre_pickup(
  p_order_id uuid,
  p_reason text,
  p_request_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_cached jsonb;
  v_order public.orders%rowtype;
begin
  if v_uid is null then
    perform private.raise_http_error(401, 'UNAUTHORIZED', 'Authentication required');
  end if;
  v_cached := private.get_idempotent_response(p_request_id, v_uid, 'driver_unassign_pre_pickup');
  if v_cached is not null then
    return v_cached;
  end if;

  select * into v_order from public.orders where id = p_order_id;
  if not found or v_order.driver_id <> v_uid then
    perform private.raise_http_error(409, 'INVALID_ORDER', 'Order is not assigned to you');
  end if;

  v_cached := private.requeue_pre_pickup_driver(
    p_order_id,
    coalesce(nullif(trim(p_reason), ''), 'driver_released_job'),
    v_uid,
    'driver'
  );
  perform private.save_idempotent_response(p_request_id, v_uid, 'driver_unassign_pre_pickup', v_cached);
  return v_cached;
end;
$$;
grant execute on function public.driver_unassign_pre_pickup(uuid, text, uuid) to authenticated;

create or replace function public.driver_report_mid_route_emergency(
  p_order_id uuid,
  p_reason text,
  p_request_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_cached jsonb;
  v_order public.orders%rowtype;
begin
  if v_uid is null then
    perform private.raise_http_error(401, 'UNAUTHORIZED', 'Authentication required');
  end if;
  v_cached := private.get_idempotent_response(p_request_id, v_uid, 'driver_report_mid_route_emergency');
  if v_cached is not null then
    return v_cached;
  end if;

  select * into v_order from public.orders where id = p_order_id;
  if not found or v_order.driver_id <> v_uid then
    perform private.raise_http_error(409, 'INVALID_ORDER', 'Order is not assigned to you');
  end if;

  v_cached := private.fail_mid_route_internal(
    p_order_id,
    coalesce(nullif(trim(p_reason), ''), 'driver_emergency'),
    v_uid,
    'driver'
  );
  perform private.save_idempotent_response(p_request_id, v_uid, 'driver_report_mid_route_emergency', v_cached);
  return v_cached;
end;
$$;
grant execute on function public.driver_report_mid_route_emergency(uuid, text, uuid) to authenticated;

create or replace function public.driver_arrive_at_customer(
  p_order_id uuid,
  p_request_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_cached jsonb;
  v_order public.orders%rowtype;
begin
  if v_uid is null then
    perform private.raise_http_error(401, 'UNAUTHORIZED', 'Authentication required');
  end if;
  v_cached := private.get_idempotent_response(p_request_id, v_uid, 'driver_arrive_at_customer');
  if v_cached is not null then
    return v_cached;
  end if;

  select * into v_order from public.orders where id = p_order_id for update;
  if not found or v_order.driver_id <> v_uid or v_order.status <> 'out_for_delivery' then
    perform private.raise_http_error(409, 'INVALID_STATE', 'Order must be out_for_delivery');
  end if;

  update public.orders
  set
    arrived_at_customer = coalesce(arrived_at_customer, now()),
    customer_wait_deadline_at = coalesce(customer_wait_deadline_at, now() + interval '10 minutes'),
    driver_milestone = 'arrived_at_door',
    last_driver_activity_at = now(),
    updated_at = now()
  where id = v_order.id;

  insert into private.order_events (order_id, actor_id, actor_role, event_type)
  values (v_order.id, v_uid, 'driver', 'driver_arrived_at_customer');

  perform private.sync_driver_views(v_order.id);

  v_cached := jsonb_build_object(
    'ok', true,
    'order_id', v_order.id,
    'customer_wait_deadline_at', (select customer_wait_deadline_at from public.orders where id = v_order.id)
  );
  perform private.save_idempotent_response(p_request_id, v_uid, 'driver_arrive_at_customer', v_cached);
  return v_cached;
end;
$$;
grant execute on function public.driver_arrive_at_customer(uuid, uuid) to authenticated;

create or replace function public.driver_complete_delivery(
  p_order_id uuid,
  p_delivery_pin text,
  p_delivered_items jsonb default null, -- [{ "order_item_id": uuid, "delivered_qty": int, "issue_reason": text }]
  p_request_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_cached jsonb;
  v_order public.orders%rowtype;
  v_pin_row public.order_delivery_pins%rowtype;
  v_item record;
  v_deliv_qty integer;
  v_issue text;
  v_total_delivered integer := 0;
  v_shortfall_paise integer := 0;
  v_already_refunded integer;
  v_refund_total integer;
  v_gross_handed integer;
begin
  if v_uid is null then
    perform private.raise_http_error(401, 'UNAUTHORIZED', 'Authentication required');
  end if;
  if p_request_id is not null then
    v_cached := private.get_idempotent_response(p_request_id, v_uid, 'driver_complete_delivery');
    if v_cached is not null then
      return v_cached;
    end if;
  end if;

  select * into v_order from public.orders where id = p_order_id for update;
  if not found or v_order.driver_id <> v_uid or v_order.status <> 'out_for_delivery' then
    perform private.raise_http_error(409, 'INVALID_STATE', 'Order must be out_for_delivery');
  end if;

  perform 1 from public.sub_orders where order_id = v_order.id order by id for update;

  select * into v_pin_row from public.order_delivery_pins where order_id = v_order.id;
  if not found or v_pin_row.delivery_pin <> trim(p_delivery_pin) then
    perform private.raise_http_error(409, 'INVALID_DELIVERY_PIN', 'Invalid 4-digit customer delivery PIN');
  end if;

  for v_item in
    select oi.*, so.status as sub_status
    from public.order_items oi
    join public.sub_orders so on so.id = oi.sub_order_id
    where oi.order_id = v_order.id
    order by oi.id
    for update of oi
  loop
    if v_item.sub_status <> 'handed_over' then
      update public.order_items set delivered_qty = 0 where id = v_item.id;
      continue;
    end if;

    v_deliv_qty := v_item.handed_over_qty;
    v_issue := null;

    if p_delivered_items is not null then
      select
        (x->>'delivered_qty')::integer,
        nullif(trim(x->>'issue_reason'), '')
      into v_deliv_qty, v_issue
      from jsonb_array_elements(p_delivered_items) x
      where (x->>'order_item_id')::uuid = v_item.id;
      if not found or v_deliv_qty is null then
        v_deliv_qty := v_item.handed_over_qty;
        v_issue := null;
      end if;
    end if;

    if v_deliv_qty < 0 or v_deliv_qty > v_item.handed_over_qty then
      perform private.raise_http_error(400, 'INVALID_DELIVERED_QTY', 'delivered_qty must be between 0 and handed_over_qty');
    end if;

    if v_deliv_qty < v_item.handed_over_qty then
      if v_issue is null or v_issue not in ('damaged_in_transit', 'lost_in_transit', 'wrong_item_delivered') then
        perform private.raise_http_error(400, 'ISSUE_REASON_REQUIRED', 'Reason required when delivered_qty < handed_over_qty');
      end if;
      v_shortfall_paise := v_shortfall_paise + ((v_item.handed_over_qty - v_deliv_qty) * v_item.unit_price_at_checkout);

      insert into private.ops_audit_flags (flag_type, order_id, driver_id, order_item_id, details)
      values (
        'driver_delivery_issue',
        v_order.id,
        v_uid,
        v_item.id,
        jsonb_build_object('reason', v_issue, 'handed_over_qty', v_item.handed_over_qty, 'delivered_qty', v_deliv_qty)
      );
    end if;

    update public.order_items
    set
      delivered_qty = v_deliv_qty,
      delivery_issue_reason = v_issue,
      refunded_qty = ordered_qty - v_deliv_qty
    where id = v_item.id;

    v_total_delivered := v_total_delivered + v_deliv_qty;
  end loop;

  delete from public.order_delivery_pins where order_id = v_order.id;

  if v_total_delivered >= 1 then
    update public.orders
    set
      status = 'delivered',
      delivered_at = now(),
      driver_contact_phone = null,
      driver_milestone = null,
      updated_at = now()
    where id = v_order.id;

    if v_shortfall_paise > 0 and v_order.razorpay_payment_id is not null then
      perform private.enqueue_refund(
        v_order.id,
        null,
        null,
        v_order.customer_id,
        v_order.razorpay_payment_id,
        v_shortfall_paise,
        false,
        'door_delivery_shortfall',
        'door_shortfall:' || v_order.id::text
      );

      insert into public.platform_loss_entries (order_id, driver_id, amount_paise, reason)
      values (v_order.id, v_uid, v_shortfall_paise, 'door_delivery_shortfall');
    end if;
  else
    -- Zero valid items delivered -> delivery_failed, full refund incl. ₹50 delivery fee, driver earns ₹0
    update public.orders
    set
      status = 'delivery_failed',
      failure_reason = 'all_items_damaged_or_missing_at_door',
      driver_contact_phone = null,
      driver_milestone = null,
      updated_at = now()
    where id = v_order.id;

    select coalesce(sum(amount_paise), 0)::integer into v_already_refunded
    from public.customer_refund_entries
    where order_id = v_order.id;

    v_refund_total := greatest(v_order.captured_paise - v_already_refunded, 0);

    if v_refund_total > 0 and v_order.razorpay_payment_id is not null then
      perform private.enqueue_refund(
        v_order.id,
        null,
        null,
        v_order.customer_id,
        v_order.razorpay_payment_id,
        v_refund_total,
        not v_order.delivery_fee_refunded,
        'all_items_damaged_or_missing_at_door',
        'door_zero_fail:' || v_order.id::text
      );
    end if;

    select coalesce(sum(sle.gross_handed_over_paise), 0)::integer
    into v_gross_handed
    from public.shop_ledger_entries sle
    where sle.order_id = v_order.id;

    if v_gross_handed > 0 then
      insert into public.platform_loss_entries (order_id, driver_id, amount_paise, reason)
      values (v_order.id, v_uid, v_gross_handed, 'all_items_damaged_or_missing_at_door');
    end if;
  end if;

  insert into private.order_events (order_id, actor_id, actor_role, event_type, payload)
  values (
    v_order.id, v_uid, 'driver',
    case when v_total_delivered >= 1 then 'order_delivered' else 'order_delivery_failed_at_door' end,
    jsonb_build_object('total_delivered_qty', v_total_delivered, 'shortfall_paise', v_shortfall_paise)
  );

  perform private.sync_driver_views(v_order.id);

  v_cached := jsonb_build_object(
    'ok', true,
    'order_id', v_order.id,
    'status', case when v_total_delivered >= 1 then 'delivered' else 'delivery_failed' end,
    'total_delivered_qty', v_total_delivered,
    'shortfall_paise', v_shortfall_paise
  );

  if p_request_id is not null then
    perform private.save_idempotent_response(p_request_id, v_uid, 'driver_complete_delivery', v_cached);
  end if;
  return v_cached;
end;
$$;
grant execute on function public.driver_complete_delivery(uuid, text, jsonb, uuid) to authenticated;

-- Customer unreachable (after 10-min wait), invalid address (after 10-min wait), or intact refusal
-- Decision 25 Strict Zero-Exception Delivered-Only Billing + Customer Strike
create or replace function public.driver_fail_delivery_at_door(
  p_order_id uuid,
  p_reason text, -- 'customer_unreachable' | 'invalid_address' | 'customer_refused'
  p_request_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_cached jsonb;
  v_order public.orders%rowtype;
  v_already_refunded integer;
  v_refund_total integer;
  v_gross_handed integer;
begin
  if v_uid is null then
    perform private.raise_http_error(401, 'UNAUTHORIZED', 'Authentication required');
  end if;
  if p_reason not in ('customer_unreachable', 'invalid_address', 'customer_refused') then
    perform private.raise_http_error(400, 'INVALID_REASON', 'Invalid customer-fault delivery failure reason');
  end if;

  v_cached := private.get_idempotent_response(p_request_id, v_uid, 'driver_fail_delivery_at_door');
  if v_cached is not null then
    return v_cached;
  end if;

  select * into v_order from public.orders where id = p_order_id for update;
  if not found or v_order.driver_id <> v_uid or v_order.status <> 'out_for_delivery' then
    perform private.raise_http_error(409, 'INVALID_STATE', 'Order must be out_for_delivery');
  end if;

  if p_reason in ('customer_unreachable', 'invalid_address') then
    if v_order.arrived_at_customer is null or now() < v_order.customer_wait_deadline_at then
      perform private.raise_http_error(
        409,
        'WAIT_TIMER_ACTIVE',
        'You must wait 10 minutes after arrival before marking customer unreachable or invalid address'
      );
    end if;
  end if;

  perform 1 from public.sub_orders where order_id = v_order.id order by id for update;

  update public.order_items
  set
    delivered_qty = 0,
    refunded_qty = ordered_qty
  where order_id = v_order.id;

  delete from public.order_delivery_pins where order_id = v_order.id;

  update public.orders
  set
    status = 'delivery_failed',
    failure_reason = p_reason,
    driver_contact_phone = null,
    driver_milestone = null,
    updated_at = now()
  where id = v_order.id;

  select coalesce(sum(amount_paise), 0)::integer into v_already_refunded
  from public.customer_refund_entries
  where order_id = v_order.id;

  v_refund_total := greatest(v_order.captured_paise - v_already_refunded, 0);

  if v_refund_total > 0 and v_order.razorpay_payment_id is not null then
    perform private.enqueue_refund(
      v_order.id,
      null,
      null,
      v_order.customer_id,
      v_order.razorpay_payment_id,
      v_refund_total,
      not v_order.delivery_fee_refunded,
      p_reason,
      'customer_fault_fail:' || v_order.id::text
    );
  end if;

  select coalesce(sum(sle.gross_handed_over_paise), 0)::integer
  into v_gross_handed
  from public.shop_ledger_entries sle
  where sle.order_id = v_order.id;

  -- Driver earns ₹50 delivery fee for completing the trip & protocol -> platform absorbs gross_handed + 5000
  insert into public.platform_loss_entries (order_id, driver_id, amount_paise, reason)
  values (v_order.id, v_uid, v_gross_handed + 5000, p_reason);

  -- Record strike on customer account
  update public.customer_profiles
  set abuse_strikes = abuse_strikes + 1
  where user_id = v_order.customer_id;

  insert into private.order_events (order_id, actor_id, actor_role, event_type, payload)
  values (
    v_order.id, v_uid, 'driver', 'delivery_failed_customer_fault',
    jsonb_build_object('reason', p_reason, 'refund_paise', v_refund_total, 'platform_loss_paise', v_gross_handed + 5000)
  );

  perform private.sync_driver_views(v_order.id);

  v_cached := jsonb_build_object(
    'ok', true,
    'order_id', v_order.id,
    'status', 'delivery_failed',
    'reason', p_reason,
    'refund_paise', v_refund_total
  );
  perform private.save_idempotent_response(p_request_id, v_uid, 'driver_fail_delivery_at_door', v_cached);
  return v_cached;
end;
$$;
grant execute on function public.driver_fail_delivery_at_door(uuid, text, uuid) to authenticated;

-- -----------------------------------------------------------------------------
-- 4. Post-Delivery Dispute RPCs (Decision 26 + Strike Rules)
-- -----------------------------------------------------------------------------

create or replace function private.apply_dispute_approval(
  p_dispute public.order_disputes%rowtype,
  p_order public.orders%rowtype,
  p_reviewer_note text
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_item record;
  v_items_refund integer := 0;
  v_delivery_refund integer := 0;
  v_total_refund integer;
begin
  for v_item in
    select di.order_item_id, di.issue_type, di.disputed_qty, oi.unit_price_at_checkout, oi.shop_id
    from public.order_dispute_items di
    join public.order_items oi on oi.id = di.order_item_id
    where di.dispute_id = p_dispute.id
    order by di.order_item_id
  loop
    update public.order_items
    set refunded_qty = refunded_qty + v_item.disputed_qty
    where id = v_item.order_item_id;

    v_items_refund := v_items_refund + (v_item.disputed_qty * v_item.unit_price_at_checkout);

    if v_item.issue_type in ('wrong_item', 'missing') then
      insert into private.ops_audit_flags (flag_type, order_id, shop_id, order_item_id, details)
      values (
        'shop_pack_issue', p_order.id, v_item.shop_id, v_item.order_item_id,
        jsonb_build_object('issue_type', v_item.issue_type, 'disputed_qty', v_item.disputed_qty)
      );
    end if;

    if v_item.issue_type in ('damaged', 'wrong_item') then
      insert into private.ops_audit_flags (flag_type, order_id, driver_id, order_item_id, details)
      values (
        'driver_delivery_issue', p_order.id, p_order.driver_id, v_item.order_item_id,
        jsonb_build_object('issue_type', v_item.issue_type, 'disputed_qty', v_item.disputed_qty)
      );
    end if;
  end loop;

  if p_dispute.is_full_order_claim and not p_order.delivery_fee_refunded then
    v_delivery_refund := 5000;
  end if;

  v_total_refund := v_items_refund + v_delivery_refund;

  update public.order_disputes
  set
    status = 'approved',
    reviewer_note = p_reviewer_note,
    refund_amount_paise = v_total_refund,
    includes_delivery_fee = (v_delivery_refund > 0),
    resolved_at = now()
  where id = p_dispute.id;

  if v_total_refund > 0 and p_order.razorpay_payment_id is not null then
    perform private.enqueue_refund(
      p_order.id,
      null,
      p_dispute.id,
      p_order.customer_id,
      p_order.razorpay_payment_id,
      v_total_refund,
      (v_delivery_refund > 0),
      'post_delivery_dispute_approved',
      'dispute:' || p_dispute.id::text
    );

    insert into public.platform_loss_entries (order_id, dispute_id, driver_id, amount_paise, reason)
    values (p_order.id, p_dispute.id, p_order.driver_id, v_total_refund, 'post_delivery_dispute_approved');
  end if;

  return v_total_refund;
end;
$$;

create or replace function public.submit_order_dispute(
  p_order_id uuid,
  p_items jsonb, -- [{ "order_item_id": uuid, "issue_type": "missing"|"damaged"|"wrong_item", "disputed_qty": int }]
  p_note text,
  p_photo_paths text[],
  p_request_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_cached jsonb;
  v_order public.orders%rowtype;
  v_customer public.customer_profiles%rowtype;
  v_item record;
  v_oi public.order_items%rowtype;
  v_needs_photo boolean := false;
  v_total_disputed integer := 0;
  v_total_delivered integer := 0;
  v_is_full_claim boolean := false;
  v_approved_30d integer := 0;
  v_repeat_full boolean := false;
  v_auto_approve boolean := false;
  v_dispute_id uuid;
  v_dispute_row public.order_disputes%rowtype;
  v_refund_paise integer := 0;
begin
  if v_uid is null then
    perform private.raise_http_error(401, 'UNAUTHORIZED', 'Authentication required');
  end if;

  v_cached := private.get_idempotent_response(p_request_id, v_uid, 'submit_order_dispute');
  if v_cached is not null then
    return v_cached;
  end if;

  select * into v_order from public.orders where id = p_order_id for update;
  if not found or v_order.customer_id <> v_uid then
    perform private.raise_http_error(404, 'ORDER_NOT_FOUND', 'Order not found');
  end if;

  if v_order.status <> 'delivered' or v_order.delivered_at is null then
    perform private.raise_http_error(409, 'ORDER_NOT_DELIVERED', 'Disputes can only be filed on delivered orders');
  end if;

  if now() > (v_order.delivered_at + interval '2 hours') then
    perform private.raise_http_error(409, 'DISPUTE_WINDOW_EXPIRED', 'The 2-hour post-delivery claim window has passed');
  end if;

  if exists (select 1 from public.order_disputes where order_id = v_order.id) then
    perform private.raise_http_error(409, 'DISPUTE_ALREADY_EXISTS', 'Only one consolidated dispute is allowed per order');
  end if;

  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    perform private.raise_http_error(400, 'NO_ITEMS_SELECTED', 'Select at least one delivered item to dispute');
  end if;

  select * into v_customer from public.customer_profiles where user_id = v_uid for update;

  select coalesce(sum(delivered_qty), 0)::integer into v_total_delivered
  from public.order_items
  where order_id = v_order.id;

  -- Validate every disputed item
  for v_item in
    select
      (x->>'order_item_id')::uuid as order_item_id,
      x->>'issue_type' as issue_type,
      (x->>'disputed_qty')::integer as disputed_qty
    from jsonb_array_elements(p_items) x
    order by (x->>'order_item_id')::uuid
  loop
    select * into v_oi from public.order_items where id = v_item.order_item_id and order_id = v_order.id for update;
    if not found then
      perform private.raise_http_error(404, 'ORDER_ITEM_NOT_FOUND', 'Order item does not belong to this order');
    end if;

    if v_item.issue_type not in ('missing', 'damaged', 'wrong_item') then
      perform private.raise_http_error(400, 'INVALID_ISSUE_TYPE', 'Invalid dispute issue type');
    end if;

    if v_item.disputed_qty is null or v_item.disputed_qty < 1 or v_item.disputed_qty > coalesce(v_oi.delivered_qty, 0) then
      perform private.raise_http_error(400, 'INVALID_DISPUTED_QTY', 'disputed_qty must be between 1 and delivered_qty');
    end if;

    if v_item.issue_type in ('damaged', 'wrong_item') then
      v_needs_photo := true;
    end if;

    v_total_disputed := v_total_disputed + v_item.disputed_qty;
  end loop;

  if v_needs_photo and (p_photo_paths is null or coalesce(array_length(p_photo_paths, 1), 0) = 0) then
    perform private.raise_http_error(400, 'PHOTO_REQUIRED', 'Photo proof is mandatory for damaged or wrong_item claims');
  end if;

  v_is_full_claim := (v_total_delivered > 0 and v_total_disputed = v_total_delivered);

  select count(*)::integer into v_approved_30d
  from public.order_disputes
  where customer_id = v_uid
    and status = 'approved'
    and created_at >= now() - interval '30 days';

  select exists (
    select 1 from public.order_disputes
    where customer_id = v_uid and is_full_order_claim = true and status = 'approved'
  ) into v_repeat_full;

  -- Auto-approval: 0 abuse strikes, < 2 approved disputes in past 30 days, and not repeat full-order claim
  v_auto_approve := (
    v_customer.abuse_strikes = 0
    and v_approved_30d < 2
    and not (v_is_full_claim and v_repeat_full)
  );

  insert into public.order_disputes (
    order_id, customer_id, status, is_full_order_claim, customer_note, photo_paths
  )
  values (
    v_order.id, v_uid,
    case when v_auto_approve then 'submitted' else 'under_review' end,
    v_is_full_claim,
    coalesce(trim(p_note), ''),
    coalesce(p_photo_paths, '{}')
  )
  returning id into v_dispute_id;

  insert into public.order_dispute_items (dispute_id, order_item_id, issue_type, disputed_qty)
  select
    v_dispute_id,
    (x->>'order_item_id')::uuid,
    x->>'issue_type',
    (x->>'disputed_qty')::integer
  from jsonb_array_elements(p_items) x;

  if v_auto_approve then
    select * into v_dispute_row from public.order_disputes where id = v_dispute_id for update;
    v_refund_paise := private.apply_dispute_approval(v_dispute_row, v_order, 'Auto-approved (clean account history)');
  end if;

  insert into private.order_events (order_id, actor_id, actor_role, event_type, payload)
  values (
    v_order.id, v_uid, 'customer', 'dispute_submitted',
    jsonb_build_object('dispute_id', v_dispute_id, 'auto_approved', v_auto_approve, 'refund_paise', v_refund_paise)
  );

  v_cached := jsonb_build_object(
    'ok', true,
    'dispute_id', v_dispute_id,
    'status', case when v_auto_approve then 'approved' else 'under_review' end,
    'refund_paise', v_refund_paise
  );
  perform private.save_idempotent_response(p_request_id, v_uid, 'submit_order_dispute', v_cached);
  return v_cached;
end;
$$;
grant execute on function public.submit_order_dispute(uuid, jsonb, text, text[], uuid) to authenticated;

-- Service-role admin review RPC for under_review disputes
create or replace function public.resolve_order_dispute(
  p_dispute_id uuid,
  p_decision text, -- 'approved' | 'rejected'
  p_reviewer_note text,
  p_is_fraud boolean default false,
  p_request_id uuid default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_dispute public.order_disputes%rowtype;
  v_order public.orders%rowtype;
  v_refund_paise integer := 0;
begin
  if p_decision not in ('approved', 'rejected') then
    perform private.raise_http_error(400, 'INVALID_DECISION', 'Decision must be approved or rejected');
  end if;
  if nullif(trim(coalesce(p_reviewer_note, '')), '') is null then
    perform private.raise_http_error(400, 'NOTE_REQUIRED', 'Reviewer note is required');
  end if;

  select * into v_dispute from public.order_disputes where id = p_dispute_id for update;
  if not found then
    perform private.raise_http_error(404, 'DISPUTE_NOT_FOUND', 'Dispute not found');
  end if;
  if v_dispute.status <> 'under_review' then
    perform private.raise_http_error(409, 'ALREADY_RESOLVED', 'Dispute is already resolved: ' || v_dispute.status);
  end if;

  select * into v_order from public.orders where id = v_dispute.order_id for update;

  if p_decision = 'approved' then
    v_refund_paise := private.apply_dispute_approval(v_dispute, v_order, trim(p_reviewer_note));
  else
    update public.order_disputes
    set status = 'rejected', reviewer_note = trim(p_reviewer_note), resolved_at = now()
    where id = v_dispute.id;

    if p_is_fraud then
      update public.customer_profiles
      set abuse_strikes = abuse_strikes + 1
      where user_id = v_dispute.customer_id;
    end if;
  end if;

  insert into private.order_events (order_id, actor_role, event_type, payload)
  values (
    v_order.id, 'admin', 'dispute_resolved',
    jsonb_build_object('dispute_id', v_dispute.id, 'decision', p_decision, 'is_fraud', p_is_fraud, 'refund_paise', v_refund_paise)
  );

  return jsonb_build_object(
    'ok', true,
    'dispute_id', v_dispute.id,
    'status', p_decision,
    'refund_paise', v_refund_paise
  );
end;
$$;
grant execute on function public.resolve_order_dispute(uuid, text, text, boolean, uuid) to service_role;

-- -----------------------------------------------------------------------------
-- 5. Timeout Worker & Financial Invariant Checker
-- -----------------------------------------------------------------------------

create or replace function public.process_due_timeouts()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_sub record;
  v_order public.orders%rowtype;
  v_sub_row public.sub_orders%rowtype;
  v_shop_timeouts integer := 0;
  v_dispatch_timeouts integer := 0;
  v_pre_pickup_abandoned integer := 0;
  v_mid_route_abandoned integer := 0;
begin
  -- 1) 5-minute shop acceptance timeouts
  for v_sub in
    select so.id, so.order_id
    from public.sub_orders so
    where so.status = 'pending_shop'
      and so.accept_deadline_at is not null
      and so.accept_deadline_at <= now()
    order by so.order_id, so.id
  loop
    select * into v_order from public.orders where id = v_sub.order_id for update;
    select * into v_sub_row from public.sub_orders where id = v_sub.id for update;
    if v_sub_row.status = 'pending_shop' and v_sub_row.accept_deadline_at <= now() then
      perform private.reject_sub_order_internal(
        v_order, v_sub_row, 'shop_timeout', true, null, 'system'
      );
      v_shop_timeouts := v_shop_timeouts + 1;
    end if;
  end loop;

  -- 2) 30-minute (or 45-min reassigned) unclaimed driver timeouts
  for v_order in
    select *
    from public.orders o
    where o.status = 'preparing'
      and o.driver_id is null
      and o.driver_assign_deadline_at is not null
      and o.driver_assign_deadline_at <= now()
      and not exists (select 1 from public.sub_orders so where so.order_id = o.id and so.status = 'pending_shop')
    order by o.id
  loop
    perform private.cancel_no_driver_available(v_order.id);
    v_dispatch_timeouts := v_dispatch_timeouts + 1;
  end loop;

  -- 3) Pre-pickup driver abandonment (15m with zero arrivals OR 25m with zero pickups)
  for v_order in
    select *
    from public.orders o
    where o.status = 'driver_assigned'
      and o.driver_id is not null
      and not exists (select 1 from public.sub_orders so where so.order_id = o.id and so.status = 'handed_over')
      and (
        (now() >= o.driver_claimed_at + interval '15 minutes'
         and not exists (select 1 from public.sub_orders so where so.order_id = o.id and so.arrived_at is not null))
        or now() >= o.driver_claimed_at + interval '25 minutes'
      )
    order by o.id
  loop
    perform private.requeue_pre_pickup_driver(
      v_order.id, 'driver_abandoned_pre_pickup', null, 'system'
    );
    v_pre_pickup_abandoned := v_pre_pickup_abandoned + 1;
  end loop;

  -- 4) Mid-route driver abandonment (45m inactive after last activity with >= 1 handed_over)
  for v_order in
    select *
    from public.orders o
    where o.status in ('driver_assigned', 'out_for_delivery')
      and o.driver_id is not null
      and o.last_driver_activity_at is not null
      and now() >= o.last_driver_activity_at + interval '45 minutes'
      and exists (select 1 from public.sub_orders so where so.order_id = o.id and so.status = 'handed_over')
    order by o.id
  loop
    perform private.fail_mid_route_internal(
      v_order.id, 'driver_abandoned_mid_route', null, 'system'
    );
    v_mid_route_abandoned := v_mid_route_abandoned + 1;
  end loop;

  return jsonb_build_object(
    'ok', true,
    'shop_timeouts', v_shop_timeouts,
    'dispatch_timeouts', v_dispatch_timeouts,
    'pre_pickup_abandoned', v_pre_pickup_abandoned,
    'mid_route_abandoned', v_mid_route_abandoned
  );
end;
$$;
grant execute on function public.process_due_timeouts() to service_role;

-- Reconciliation helper proving:
-- customer_net_paid + platform_loss = sum(shop_net_owed) + sum(platform_fee) + driver_fee
create or replace function public.verify_order_ledger_invariant(p_order_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_order public.orders%rowtype;
  v_captured integer;
  v_refunded integer;
  v_net_paid integer;
  v_platform_loss integer;
  v_shop_net integer;
  v_platform_fee integer;
  v_driver_fee integer;
  v_lhs integer;
  v_rhs integer;
begin
  select * into v_order from public.orders where id = p_order_id;
  if not found then
    perform private.raise_http_error(404, 'ORDER_NOT_FOUND', 'Order not found');
  end if;

  v_captured := v_order.captured_paise;
  select coalesce(sum(amount_paise), 0)::integer into v_refunded
  from public.customer_refund_entries where order_id = p_order_id;
  v_net_paid := v_captured - v_refunded;

  select coalesce(sum(amount_paise), 0)::integer into v_platform_loss
  from public.platform_loss_entries where order_id = p_order_id;

  select
    coalesce(sum(shop_net_owed_paise), 0)::integer,
    coalesce(sum(platform_fee_paise), 0)::integer
  into v_shop_net, v_platform_fee
  from public.shop_ledger_entries where order_id = p_order_id;

  select coalesce(dj.driver_fee_paise, 0)::integer into v_driver_fee
  from public.driver_jobs dj where dj.order_id = p_order_id;
  v_driver_fee := coalesce(v_driver_fee, 0);

  v_lhs := v_net_paid + v_platform_loss;
  v_rhs := v_shop_net + v_platform_fee + v_driver_fee;

  return jsonb_build_object(
    'order_id', p_order_id,
    'status', v_order.status,
    'captured_paise', v_captured,
    'refunded_paise', v_refunded,
    'customer_net_paid_paise', v_net_paid,
    'platform_loss_paise', v_platform_loss,
    'shop_net_owed_paise', v_shop_net,
    'platform_fee_paise', v_platform_fee,
    'driver_fee_paise', v_driver_fee,
    'lhs_paise', v_lhs,
    'rhs_paise', v_rhs,
    'balanced', (v_lhs = v_rhs)
  );
end;
$$;
grant execute on function public.verify_order_ledger_invariant(uuid) to service_role;
