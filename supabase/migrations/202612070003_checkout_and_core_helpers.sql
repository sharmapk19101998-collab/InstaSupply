-- =============================================================================
-- Migration 0003: Private Helpers, Checkout, Payment Activation & Cart RPCs
-- Canonical lock order: orders -> sub_orders (id) -> order_items (id) -> catalog_items (id)
-- =============================================================================

-- Ensure new functions do not inherit PUBLIC/anon execute privileges
alter default privileges for role postgres in schema public
  revoke execute on functions from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 1. Private Helper Functions (never directly callable by anon/authenticated)
-- -----------------------------------------------------------------------------

create or replace function private.raise_http_error(
  p_status integer,
  p_code text,
  p_message text,
  p_extra jsonb default '{}'::jsonb
)
returns void
language plpgsql
as $$
begin
  raise sqlstate 'PGRST' using
    message = (jsonb_build_object(
      'code', p_code,
      'message', p_message
    ) || coalesce(p_extra, '{}'::jsonb))::text,
    detail = jsonb_build_object('status', p_status)::text;
end;
$$;

create or replace function private.generate_pin4()
returns char(4)
language sql
volatile
as $$
  select lpad((floor(random() * 10000)::integer)::text, 4, '0')::char(4);
$$;

create or replace function private.get_idempotent_response(
  p_request_id uuid,
  p_actor_id uuid,
  p_rpc_name text
)
returns jsonb
language sql
security definer
set search_path = ''
as $$
  select r.response
  from private.rpc_idempotency r
  where r.request_id = p_request_id
    and r.actor_id = p_actor_id
    and r.rpc_name = p_rpc_name;
$$;

create or replace function private.save_idempotent_response(
  p_request_id uuid,
  p_actor_id uuid,
  p_rpc_name text,
  p_response jsonb
)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into private.rpc_idempotency (request_id, actor_id, rpc_name, response)
  values (p_request_id, p_actor_id, p_rpc_name, p_response)
  on conflict (request_id, actor_id, rpc_name) do nothing;
$$;

-- Enqueue idempotent refund + ledger obligation in one atomic transaction
create or replace function private.enqueue_refund(
  p_order_id uuid,
  p_sub_order_id uuid,
  p_dispute_id uuid,
  p_customer_id uuid,
  p_razorpay_payment_id text,
  p_amount_paise integer,
  p_includes_delivery_fee boolean,
  p_reason text,
  p_idempotency_key text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_entry_id uuid;
  v_captured integer;
  v_already_refunded integer;
begin
  if p_amount_paise <= 0 then
    return null;
  end if;

  select o.captured_paise into v_captured
  from public.orders o
  where o.id = p_order_id;

  select coalesce(sum(cre.amount_paise), 0)::integer into v_already_refunded
  from public.customer_refund_entries cre
  where cre.order_id = p_order_id;

  if v_already_refunded + p_amount_paise > v_captured then
    perform private.raise_http_error(
      409,
      'REFUND_EXCEEDS_CAPTURED',
      'Cumulative refunds cannot exceed captured payment total'
    );
  end if;

  insert into public.customer_refund_entries (
    order_id,
    sub_order_id,
    dispute_id,
    customer_id,
    amount_paise,
    includes_delivery_fee,
    reason,
    provider_status,
    idempotency_key
  )
  values (
    p_order_id,
    p_sub_order_id,
    p_dispute_id,
    p_customer_id,
    p_amount_paise,
    p_includes_delivery_fee,
    p_reason,
    'pending',
    p_idempotency_key
  )
  on conflict (idempotency_key) do nothing
  returning id into v_entry_id;

  if v_entry_id is null then
    select id into v_entry_id
    from public.customer_refund_entries
    where idempotency_key = p_idempotency_key;
    return v_entry_id;
  end if;

  insert into public.refund_outbox (
    refund_entry_id,
    order_id,
    razorpay_payment_id,
    amount_paise,
    idempotency_key,
    status
  )
  values (
    v_entry_id,
    p_order_id,
    p_razorpay_payment_id,
    p_amount_paise,
    p_idempotency_key,
    'pending'
  )
  on conflict (idempotency_key) do nothing;

  if p_includes_delivery_fee then
    update public.orders
    set delivery_fee_refunded = true, updated_at = now()
    where id = p_order_id;
  end if;

  return v_entry_id;
end;
$$;

-- Synchronize driver-scoped projection tables from authoritative orders/sub_orders/order_items
-- Strips PII, prices, rejected stops, and cleans up history on terminal states
create or replace function private.sync_driver_views(p_order_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_order public.orders%rowtype;
  v_pending_count integer;
  v_surviving_count integer;
  v_total_items integer;
  v_shop_summary jsonb;
  v_driver_fee integer := 0;
  v_is_terminal boolean;
  v_completed_at timestamptz;
begin
  select * into v_order
  from public.orders o
  where o.id = p_order_id;

  if not found then
    return;
  end if;

  -- Only publish/maintain driver_jobs once all shops have responded and parent is dispatchable or past preparing
  if v_order.status in ('pending_payment', 'awaiting_shops', 'payment_failed') then
    delete from public.driver_manifest_items where order_id = p_order_id;
    delete from public.driver_pickup_stops where order_id = p_order_id;
    delete from public.driver_jobs where order_id = p_order_id;
    return;
  end if;

  select count(*)::integer into v_pending_count
  from public.sub_orders so
  where so.order_id = p_order_id and so.status = 'pending_shop';

  select count(*)::integer into v_surviving_count
  from public.sub_orders so
  where so.order_id = p_order_id and so.status in ('accepted', 'ready_for_pickup', 'handed_over');

  -- Still waiting for other shops to respond while status = preparing
  if v_order.status = 'preparing' and (v_pending_count > 0 or v_surviving_count = 0) then
    delete from public.driver_manifest_items where order_id = p_order_id;
    delete from public.driver_pickup_stops where order_id = p_order_id;
    delete from public.driver_jobs where order_id = p_order_id;
    return;
  end if;

  v_is_terminal := v_order.status in ('delivered', 'cancelled', 'delivery_failed');

  if v_order.status = 'delivered' then
    v_driver_fee := 5000;
    v_completed_at := v_order.delivered_at;
  elsif v_order.status = 'delivery_failed' then
    if v_order.failure_reason in ('customer_unreachable', 'invalid_address', 'customer_refused') then
      v_driver_fee := 5000;
    else
      v_driver_fee := 0;
    end if;
    v_completed_at := v_order.updated_at;
  elsif v_order.status = 'cancelled' then
    v_driver_fee := 0;
    v_completed_at := v_order.updated_at;
  else
    v_driver_fee := 0;
    v_completed_at := null;
  end if;

  -- Participating shops summary (strip addresses on terminal states per Decision 15 #4)
  select
    coalesce(
      jsonb_agg(
        case
          when v_is_terminal then
            jsonb_build_object('shop_id', s.id, 'name', s.name)
          else
            jsonb_build_object('shop_id', s.id, 'name', s.name, 'address', s.address)
        end
        order by s.name
      ),
      '[]'::jsonb
    )
  into v_shop_summary
  from public.sub_orders so
  join public.shops s on s.id = so.shop_id
  where so.order_id = p_order_id
    and (
      so.status in ('accepted', 'ready_for_pickup', 'handed_over')
      or (v_is_terminal and so.status = 'handed_over')
    );

  -- Fallback if order was cancelled before any handoff while driver was assigned
  if v_is_terminal and jsonb_array_length(v_shop_summary) = 0 then
    select coalesce(
      jsonb_agg(jsonb_build_object('shop_id', s.id, 'name', s.name) order by s.name),
      '[]'::jsonb
    )
    into v_shop_summary
    from public.sub_orders so
    join public.shops s on s.id = so.shop_id
    where so.order_id = p_order_id
      and so.status <> 'rejected';
  end if;

  select coalesce(
    sum(coalesce(oi.packed_qty, oi.accepted_qty, 0)),
    0
  )::integer
  into v_total_items
  from public.order_items oi
  join public.sub_orders so on so.id = oi.sub_order_id
  where oi.order_id = p_order_id
    and so.status in ('accepted', 'ready_for_pickup', 'handed_over');

  insert into public.driver_jobs (
    order_id,
    driver_id,
    status,
    delivery_neighborhood,
    stop_count,
    total_item_count,
    delivery_fee_paise,
    driver_fee_paise,
    shop_names_summary,
    excluded_driver_ids,
    driver_assign_deadline_at,
    arrived_at_customer,
    customer_wait_deadline_at,
    completed_at,
    updated_at
  )
  values (
    v_order.id,
    v_order.driver_id,
    v_order.status,
    v_order.delivery_neighborhood,
    v_surviving_count,
    v_total_items,
    v_order.delivery_fee_paise,
    v_driver_fee,
    v_shop_summary,
    v_order.excluded_driver_ids,
    v_order.driver_assign_deadline_at,
    v_order.arrived_at_customer,
    v_order.customer_wait_deadline_at,
    v_completed_at,
    now()
  )
  on conflict (order_id) do update set
    driver_id = excluded.driver_id,
    status = excluded.status,
    delivery_neighborhood = excluded.delivery_neighborhood,
    stop_count = excluded.stop_count,
    total_item_count = excluded.total_item_count,
    driver_fee_paise = excluded.driver_fee_paise,
    shop_names_summary = excluded.shop_names_summary,
    excluded_driver_ids = excluded.excluded_driver_ids,
    driver_assign_deadline_at = excluded.driver_assign_deadline_at,
    arrived_at_customer = excluded.arrived_at_customer,
    customer_wait_deadline_at = excluded.customer_wait_deadline_at,
    completed_at = excluded.completed_at,
    updated_at = now();

  -- Wipe pickup stops and manifest items when unassigned or terminal
  if v_order.driver_id is null or v_is_terminal then
    delete from public.driver_manifest_items where order_id = p_order_id;
    delete from public.driver_pickup_stops where order_id = p_order_id;
    return;
  end if;

  -- Upsert active stops (non-rejected/cancelled only)
  delete from public.driver_pickup_stops dps
  where dps.order_id = p_order_id
    and exists (
      select 1 from public.sub_orders so
      where so.id = dps.sub_order_id
        and so.status in ('rejected', 'cancelled')
    );

  insert into public.driver_pickup_stops (
    sub_order_id,
    order_id,
    shop_id,
    shop_name,
    shop_address,
    sub_order_status,
    manifest_version,
    handoff_mismatch_flagged,
    arrived_at
  )
  select
    so.id,
    so.order_id,
    so.shop_id,
    s.name,
    s.address,
    so.status,
    so.manifest_version,
    so.handoff_mismatch_flagged,
    so.arrived_at
  from public.sub_orders so
  join public.shops s on s.id = so.shop_id
  where so.order_id = p_order_id
    and so.status in ('accepted', 'ready_for_pickup', 'handed_over')
  on conflict (sub_order_id) do update set
    sub_order_status = excluded.sub_order_status,
    manifest_version = excluded.manifest_version,
    handoff_mismatch_flagged = excluded.handoff_mismatch_flagged,
    arrived_at = excluded.arrived_at;

  -- Upsert active manifest items (no prices!)
  delete from public.driver_manifest_items dmi
  where dmi.order_id = p_order_id
    and exists (
      select 1 from public.sub_orders so
      where so.id = dmi.sub_order_id
        and so.status in ('rejected', 'cancelled')
    );

  insert into public.driver_manifest_items (
    order_item_id,
    order_id,
    sub_order_id,
    shop_id,
    item_name,
    accepted_qty,
    packed_qty,
    handed_over_qty,
    delivered_qty
  )
  select
    oi.id,
    oi.order_id,
    oi.sub_order_id,
    oi.shop_id,
    oi.item_name,
    oi.accepted_qty,
    oi.packed_qty,
    oi.handed_over_qty,
    oi.delivered_qty
  from public.order_items oi
  join public.sub_orders so on so.id = oi.sub_order_id
  where oi.order_id = p_order_id
    and so.status in ('accepted', 'ready_for_pickup', 'handed_over')
    and coalesce(oi.accepted_qty, 0) > 0
  on conflict (order_item_id) do update set
    accepted_qty = excluded.accepted_qty,
    packed_qty = excluded.packed_qty,
    handed_over_qty = excluded.handed_over_qty,
    delivered_qty = excluded.delivered_qty;
end;
$$;

-- Helper: restore stock for pre-acceptance items of one or more sub-orders
create or replace function private.restore_sub_order_stock(p_sub_order_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_item record;
begin
  -- Lock catalog_items in sorted id order
  for v_item in
    select oi.catalog_item_id, oi.ordered_qty
    from public.order_items oi
    where oi.sub_order_id = p_sub_order_id
    order by oi.catalog_item_id
  loop
    perform 1 from public.catalog_items ci where ci.id = v_item.catalog_item_id for update;
    update public.catalog_items
    set stock_qty = stock_qty + v_item.ordered_qty, updated_at = now()
    where id = v_item.catalog_item_id;
  end loop;
end;
$$;

-- Helper: reject a single sub_order (explicit reject, zero-pack, or 5m shop_timeout)
-- Assumes orders row and sub_orders rows are ALREADY locked in canonical order
create or replace function private.reject_sub_order_internal(
  p_order public.orders%rowtype,
  p_sub_order public.sub_orders%rowtype,
  p_reason text,
  p_restore_stock boolean,
  p_actor_id uuid,
  p_actor_role text
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_slice_refund_paise integer := 0;
  v_pending_count integer;
  v_surviving_count integer;
  v_handed_count integer;
  v_remaining_captured integer;
  v_already_refunded integer;
  v_refund_total integer;
  v_includes_delivery boolean := false;
  v_parent_cancelled boolean := false;
begin
  -- Compute remaining refundable item amount for this sub_order
  -- Note: if previously shorted during accepted/packed, (ordered_qty - current_qty) was already refunded
  select coalesce(
    sum(
      coalesce(oi.packed_qty, oi.accepted_qty, oi.ordered_qty) * oi.unit_price_at_checkout
    ),
    0
  )::integer
  into v_slice_refund_paise
  from public.order_items oi
  where oi.sub_order_id = p_sub_order.id;

  if p_restore_stock then
    perform private.restore_sub_order_stock(p_sub_order.id);
  end if;

  -- Mark quantities down to 0 cleanly respecting monotonic check constraints
  update public.order_items
  set
    accepted_qty = coalesce(accepted_qty, 0),
    packed_qty = coalesce(packed_qty, 0),
    handed_over_qty = coalesce(handed_over_qty, 0),
    delivered_qty = 0,
    refunded_qty = ordered_qty
  where sub_order_id = p_sub_order.id;

  update public.sub_orders
  set
    status = 'rejected',
    failure_reason = p_reason,
    driver_first_name = null,
    driver_milestone_label = null,
    updated_at = now()
  where id = p_sub_order.id;

  delete from public.sub_order_pickup_pins where sub_order_id = p_sub_order.id;

  select
    count(*) filter (where status = 'pending_shop')::integer,
    count(*) filter (where status in ('accepted', 'ready_for_pickup', 'handed_over'))::integer,
    count(*) filter (where status = 'handed_over')::integer
  into v_pending_count, v_surviving_count, v_handed_count
  from public.sub_orders
  where order_id = p_order.id;

  -- If zero pending and zero surviving sub-orders remain, cancel the whole parent order & refund delivery fee
  if v_pending_count = 0 and v_surviving_count = 0 then
    v_parent_cancelled := true;
    v_includes_delivery := not p_order.delivery_fee_refunded;

    select coalesce(sum(amount_paise), 0)::integer into v_already_refunded
    from public.customer_refund_entries
    where order_id = p_order.id;

    v_remaining_captured := p_order.captured_paise - v_already_refunded;
    v_refund_total := greatest(v_remaining_captured, 0);

    update public.orders
    set
      status = 'cancelled',
      failure_reason = case
        when p_order.status = 'awaiting_shops' then 'all_shops_rejected'
        else 'unfulfilled_by_shops'
      end,
      driver_id = case when p_order.driver_id is not null then p_order.driver_id else null end,
      driver_contact_phone = null,
      driver_milestone = null,
      updated_at = now()
    where id = p_order.id;
  else
    v_refund_total := v_slice_refund_paise;
    -- If all shops have now responded and surviving >= 1 and parent still preparing/awaiting_shops -> publish to drivers
    if v_pending_count = 0 and v_surviving_count > 0 and p_order.status = 'preparing' and p_order.driver_id is null then
      update public.orders
      set
        initial_dispatch_at = coalesce(initial_dispatch_at, now()),
        driver_assign_deadline_at = coalesce(driver_assign_deadline_at, now() + interval '30 minutes'),
        driver_escape_hatch_at = coalesce(driver_escape_hatch_at, now() + interval '15 minutes'),
        updated_at = now()
      where id = p_order.id;
    elsif v_surviving_count > 0 and v_surviving_count = v_handed_count and p_order.status = 'driver_assigned' then
      -- All remaining surviving sub_orders are already handed_over -> transition to out_for_delivery
      update public.orders
      set
        status = 'out_for_delivery',
        driver_milestone = 'out_for_delivery',
        last_driver_activity_at = now(),
        updated_at = now()
      where id = p_order.id;

      insert into public.order_delivery_pins (order_id, customer_id, delivery_pin)
      values (p_order.id, p_order.customer_id, private.generate_pin4())
      on conflict (order_id) do nothing;
    end if;
  end if;

  if v_refund_total > 0 and p_order.razorpay_payment_id is not null then
    perform private.enqueue_refund(
      p_order.id,
      p_sub_order.id,
      null,
      p_order.customer_id,
      p_order.razorpay_payment_id,
      v_refund_total,
      v_includes_delivery,
      p_reason,
      'sub_reject:' || p_sub_order.id::text || ':' || p_reason
    );
  end if;

  insert into private.order_events (order_id, sub_order_id, actor_id, actor_role, event_type, payload)
  values (
    p_order.id,
    p_sub_order.id,
    p_actor_id,
    p_actor_role,
    'sub_order_rejected',
    jsonb_build_object(
      'reason', p_reason,
      'refund_paise', v_refund_total,
      'parent_cancelled', v_parent_cancelled
    )
  );

  perform private.sync_driver_views(p_order.id);

  return jsonb_build_object(
    'ok', true,
    'sub_order_id', p_sub_order.id,
    'status', 'rejected',
    'refund_paise', v_refund_total,
    'parent_cancelled', v_parent_cancelled
  );
end;
$$;

revoke execute on all functions in schema private from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 2. Customer Cart & Checkout RPCs
-- -----------------------------------------------------------------------------

create or replace function public.upsert_cart_item(
  p_catalog_item_id uuid,
  p_quantity integer
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_uid uuid := (select auth.uid());
  v_role text;
  v_item record;
begin
  if v_uid is null then
    perform private.raise_http_error(401, 'UNAUTHORIZED', 'Authentication required');
  end if;

  select p.role into v_role from public.profiles p where p.id = v_uid;
  if v_role <> 'customer' then
    perform private.raise_http_error(403, 'FORBIDDEN', 'Customer role required');
  end if;

  if p_quantity < 0 then
    perform private.raise_http_error(400, 'INVALID_QUANTITY', 'Quantity cannot be negative');
  end if;

  if p_quantity = 0 then
    delete from public.cart_items
    where customer_id = v_uid and catalog_item_id = p_catalog_item_id;
    return jsonb_build_object('ok', true, 'quantity', 0);
  end if;

  select ci.id, ci.stock_qty, ci.is_active, s.is_open, s.name as shop_name
  into v_item
  from public.catalog_items ci
  join public.shops s on s.id = ci.shop_id
  where ci.id = p_catalog_item_id;

  if not found or not v_item.is_active then
    perform private.raise_http_error(404, 'ITEM_NOT_FOUND', 'Catalog item not found');
  end if;

  if not v_item.is_open then
    perform private.raise_http_error(409, 'SHOP_CLOSED', v_item.shop_name || ' is currently closed');
  end if;

  if v_item.stock_qty = 0 then
    perform private.raise_http_error(409, 'OUT_OF_STOCK', 'Item is out of stock');
  end if;

  if p_quantity > v_item.stock_qty then
    perform private.raise_http_error(
      409,
      'INSUFFICIENT_STOCK',
      'Requested quantity exceeds available stock',
      jsonb_build_object('available_stock', v_item.stock_qty)
    );
  end if;

  insert into public.cart_items (customer_id, catalog_item_id, quantity, updated_at)
  values (v_uid, p_catalog_item_id, p_quantity, now())
  on conflict (customer_id, catalog_item_id) do update set
    quantity = excluded.quantity,
    updated_at = now();

  return jsonb_build_object('ok', true, 'catalog_item_id', p_catalog_item_id, 'quantity', p_quantity);
end;
$$;

grant execute on function public.upsert_cart_item(uuid, integer) to authenticated;

-- Service-role checkout reservation RPC called by create-razorpay-order Edge Function
create or replace function public.create_checkout_order(
  p_customer_id uuid,
  p_items jsonb, -- [{ "catalog_item_id": uuid, "quantity": int, "seen_unit_price": int }]
  p_request_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_cached jsonb;
  v_customer record;
  v_req record;
  v_item record;
  v_conflicts jsonb := '[]'::jsonb;
  v_items_total integer := 0;
  v_delivery_fee constant integer := 5000;
  v_order_id uuid;
  v_shop_id uuid;
  v_sub_order_id uuid;
  v_item_ids uuid[];
begin
  if p_request_id is not null then
    v_cached := private.get_idempotent_response(p_request_id, p_customer_id, 'create_checkout_order');
    if v_cached is not null then
      return v_cached;
    end if;
  end if;

  select cp.*, p.first_name, p.phone
  into v_customer
  from public.customer_profiles cp
  join public.profiles p on p.id = cp.user_id
  where cp.user_id = p_customer_id
  for update of cp;

  if not found then
    perform private.raise_http_error(403, 'FORBIDDEN', 'Customer profile not found');
  end if;

  if v_customer.abuse_strikes >= 3 then
    perform private.raise_http_error(
      403,
      'account_restricted',
      'Your account is restricted from placing new orders due to repeated strikes'
    );
  end if;

  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    perform private.raise_http_error(400, 'EMPTY_CART', 'Cart cannot be empty');
  end if;

  if exists (
    select 1 from jsonb_array_elements(p_items) x
    group by x->>'catalog_item_id' having count(*) > 1
  ) then
    perform private.raise_http_error(400, 'DUPLICATE_CART_ITEM', 'Duplicate catalog_item_id in cart payload');
  end if;

  select array_agg((x->>'catalog_item_id')::uuid order by (x->>'catalog_item_id')::uuid)
  into v_item_ids
  from jsonb_array_elements(p_items) x;

  -- Canonical lock on catalog_items sorted by id
  perform 1
  from public.catalog_items ci
  where ci.id = any(v_item_ids)
  order by ci.id
  for update;

  -- Validate every requested item against live DB state
  for v_req in
    select
      (x->>'catalog_item_id')::uuid as catalog_item_id,
      (x->>'quantity')::integer as quantity,
      (x->>'seen_unit_price')::integer as seen_unit_price
    from jsonb_array_elements(p_items) x
    order by (x->>'catalog_item_id')::uuid
  loop
    if v_req.quantity is null or v_req.quantity <= 0 then
      perform private.raise_http_error(400, 'INVALID_QUANTITY', 'Item quantity must be positive');
    end if;

    select ci.id, ci.shop_id, ci.name, ci.price_paise, ci.stock_qty, ci.is_active, s.is_open, s.name as shop_name
    into v_item
    from public.catalog_items ci
    join public.shops s on s.id = ci.shop_id
    where ci.id = v_req.catalog_item_id;

    if not found or not v_item.is_active then
      v_conflicts := v_conflicts || jsonb_build_object(
        'catalog_item_id', v_req.catalog_item_id,
        'reason', 'unavailable'
      );
      continue;
    end if;

    if not v_item.is_open then
      v_conflicts := v_conflicts || jsonb_build_object(
        'catalog_item_id', v_item.id,
        'item_name', v_item.name,
        'shop_name', v_item.shop_name,
        'reason', 'shop_closed'
      );
    end if;

    if v_item.price_paise <> v_req.seen_unit_price then
      v_conflicts := v_conflicts || jsonb_build_object(
        'catalog_item_id', v_item.id,
        'item_name', v_item.name,
        'reason', 'price_changed',
        'seen_unit_price', v_req.seen_unit_price,
        'current_unit_price', v_item.price_paise
      );
    end if;

    if v_item.stock_qty < v_req.quantity then
      v_conflicts := v_conflicts || jsonb_build_object(
        'catalog_item_id', v_item.id,
        'item_name', v_item.name,
        'reason', 'insufficient_stock',
        'requested_qty', v_req.quantity,
        'available_stock', v_item.stock_qty
      );
    end if;

    v_items_total := v_items_total + (v_item.price_paise * v_req.quantity);
  end loop;

  if jsonb_array_length(v_conflicts) > 0 then
    perform private.raise_http_error(
      409,
      'CART_VALIDATION_CONFLICT',
      'Some items changed price, stock, or shop availability',
      jsonb_build_object('conflicts', v_conflicts)
    );
  end if;

  -- Decrement reserved stock atomically
  for v_req in
    select
      (x->>'catalog_item_id')::uuid as catalog_item_id,
      (x->>'quantity')::integer as quantity
    from jsonb_array_elements(p_items) x
    order by (x->>'catalog_item_id')::uuid
  loop
    update public.catalog_items
    set stock_qty = stock_qty - v_req.quantity, updated_at = now()
    where id = v_req.catalog_item_id and stock_qty >= v_req.quantity;

    if not found then
      perform private.raise_http_error(409, 'INSUFFICIENT_STOCK', 'Stock changed concurrently');
    end if;
  end loop;

  -- Create parent order in pending_payment (15-min checkout hold)
  insert into public.orders (
    customer_id,
    status,
    delivery_neighborhood,
    delivery_fee_paise,
    initial_items_paise,
    initial_total_paise,
    payment_expires_at
  )
  values (
    p_customer_id,
    'pending_payment',
    v_customer.neighborhood,
    v_delivery_fee,
    v_items_total,
    v_items_total + v_delivery_fee,
    now() + interval '15 minutes'
  )
  returning id into v_order_id;

  insert into public.order_customer_contacts (
    order_id, customer_id, customer_first_name, delivery_address, customer_phone
  )
  values (
    v_order_id, p_customer_id, v_customer.first_name, v_customer.full_address, v_customer.phone
  );

  -- Create per-shop sub_orders and snapshot order_items
  for v_shop_id in
    select distinct ci.shop_id
    from jsonb_array_elements(p_items) x
    join public.catalog_items ci on ci.id = (x->>'catalog_item_id')::uuid
    order by ci.shop_id
  loop
    insert into public.sub_orders (
      order_id, shop_id, status, customer_first_name
    )
    values (
      v_order_id, v_shop_id, 'pending_payment', v_customer.first_name
    )
    returning id into v_sub_order_id;

    insert into public.order_items (
      order_id, sub_order_id, shop_id, catalog_item_id, item_name, unit_price_at_checkout, ordered_qty
    )
    select
      v_order_id,
      v_sub_order_id,
      v_shop_id,
      ci.id,
      ci.name,
      ci.price_paise,
      (x->>'quantity')::integer
    from jsonb_array_elements(p_items) x
    join public.catalog_items ci on ci.id = (x->>'catalog_item_id')::uuid
    where ci.shop_id = v_shop_id;
  end loop;

  insert into private.order_events (order_id, actor_id, actor_role, event_type, payload)
  values (
    v_order_id,
    p_customer_id,
    'customer',
    'checkout_created',
    jsonb_build_object('initial_total_paise', v_items_total + v_delivery_fee)
  );

  v_cached := jsonb_build_object(
    'ok', true,
    'order_id', v_order_id,
    'initial_items_paise', v_items_total,
    'delivery_fee_paise', v_delivery_fee,
    'initial_total_paise', v_items_total + v_delivery_fee
  );

  if p_request_id is not null then
    perform private.save_idempotent_response(p_request_id, p_customer_id, 'create_checkout_order', v_cached);
  end if;

  return v_cached;
end;
$$;

grant execute on function public.create_checkout_order(uuid, jsonb, uuid) to service_role;

-- Link Razorpay order ID onto pending order (service_role only)
create or replace function public.attach_razorpay_order(
  p_order_id uuid,
  p_razorpay_order_id text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_order public.orders%rowtype;
begin
  select * into v_order from public.orders where id = p_order_id for update;
  if not found then
    return;
  end if;

  update public.orders
  set razorpay_order_id = p_razorpay_order_id, updated_at = now()
  where id = p_order_id;

  insert into public.payment_transactions (
    order_id, customer_id, razorpay_order_id, amount_paise, status
  )
  values (
    v_order.id, v_order.customer_id, p_razorpay_order_id, v_order.initial_total_paise, 'created'
  );
end;
$$;

grant execute on function public.attach_razorpay_order(uuid, text) to service_role;

-- Activate order upon verified Razorpay capture (service_role only; idempotent)
create or replace function public.activate_order_on_capture(
  p_razorpay_order_id text,
  p_razorpay_payment_id text,
  p_amount_paise integer,
  p_currency text,
  p_event_id text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_order public.orders%rowtype;
  v_existing_payment_order uuid;
  v_so record;
begin
  -- Dedup webhook event if provided
  if p_event_id is not null then
    insert into private.processed_webhooks (event_id, event_type)
    values (p_event_id, 'payment.captured')
    on conflict (event_id) do nothing;
  end if;

  -- Check if payment_id already processed
  select order_id into v_existing_payment_order
  from public.payment_transactions
  where razorpay_payment_id = p_razorpay_payment_id and status in ('captured', 'late_refunded');

  if v_existing_payment_order is not null then
    return jsonb_build_object('ok', true, 'already_processed', true, 'order_id', v_existing_payment_order);
  end if;

  select * into v_order
  from public.orders
  where razorpay_order_id = p_razorpay_order_id
  for update;

  if not found then
    perform private.raise_http_error(404, 'ORDER_NOT_FOUND', 'Order not found for Razorpay order ID');
  end if;

  -- Lock sub_orders canonically
  perform 1 from public.sub_orders where order_id = v_order.id order by id for update;

  -- Already activated concurrently
  if v_order.status <> 'pending_payment' and v_order.status <> 'payment_failed' then
    return jsonb_build_object('ok', true, 'already_processed', true, 'order_id', v_order.id);
  end if;

  -- Late capture guard: order already expired/failed -> never resurrect; queue immediate 100% refund
  if v_order.status = 'payment_failed' then
    update public.payment_transactions
    set razorpay_payment_id = p_razorpay_payment_id, status = 'late_refunded', captured_at = now()
    where order_id = v_order.id and razorpay_order_id = p_razorpay_order_id;

    insert into private.order_events (order_id, actor_role, event_type, payload)
    values (
      v_order.id, 'system', 'late_capture_after_expiry',
      jsonb_build_object('razorpay_payment_id', p_razorpay_payment_id, 'amount_paise', p_amount_paise)
    );

    return jsonb_build_object(
      'ok', true,
      'late_capture_refund', true,
      'order_id', v_order.id,
      'razorpay_payment_id', p_razorpay_payment_id,
      'amount_paise', p_amount_paise
    );
  end if;

  -- Amount / currency mismatch guard
  if p_currency <> 'INR' or p_amount_paise <> v_order.initial_total_paise then
    -- Restore reserved stock and mark payment_failed
    for v_so in
      select id from public.sub_orders where order_id = v_order.id order by id
    loop
      perform private.restore_sub_order_stock(v_so.id);
    end loop;

    update public.sub_orders
    set status = 'cancelled', failure_reason = 'payment_amount_mismatch', updated_at = now()
    where order_id = v_order.id;

    update public.order_items
    set accepted_qty = 0, packed_qty = 0, handed_over_qty = 0, delivered_qty = 0
    where order_id = v_order.id;

    update public.orders
    set
      status = 'payment_failed',
      failure_reason = 'amount_mismatch',
      razorpay_payment_id = p_razorpay_payment_id,
      updated_at = now()
    where id = v_order.id;

    update public.payment_transactions
    set razorpay_payment_id = p_razorpay_payment_id, status = 'failed', failure_reason = 'amount_mismatch'
    where order_id = v_order.id and razorpay_order_id = p_razorpay_order_id;

    return jsonb_build_object(
      'ok', false,
      'amount_mismatch_refund', true,
      'order_id', v_order.id,
      'razorpay_payment_id', p_razorpay_payment_id,
      'amount_paise', p_amount_paise
    );
  end if;

  -- Valid capture -> activate order & sub_orders (5-minute shop SLA)
  update public.orders
  set
    status = 'awaiting_shops',
    captured_paise = p_amount_paise,
    razorpay_payment_id = p_razorpay_payment_id,
    paid_at = now(),
    updated_at = now()
  where id = v_order.id;

  update public.sub_orders
  set
    status = 'pending_shop',
    accept_deadline_at = now() + interval '5 minutes',
    updated_at = now()
  where order_id = v_order.id;

  update public.payment_transactions
  set
    razorpay_payment_id = p_razorpay_payment_id,
    status = 'captured',
    captured_at = now()
  where order_id = v_order.id and razorpay_order_id = p_razorpay_order_id;

  -- Clear customer cart now that payment is confirmed
  delete from public.cart_items where customer_id = v_order.customer_id;

  insert into private.order_events (order_id, actor_id, actor_role, event_type, payload)
  values (
    v_order.id, v_order.customer_id, 'system', 'payment_captured',
    jsonb_build_object('razorpay_payment_id', p_razorpay_payment_id, 'amount_paise', p_amount_paise)
  );

  return jsonb_build_object('ok', true, 'order_id', v_order.id, 'status', 'awaiting_shops');
end;
$$;

grant execute on function public.activate_order_on_capture(text, text, integer, text, text) to service_role;

-- Fail pending_payment order (decline or 15m expiry) and restore reserved stock, keeping cart intact
create or replace function public.fail_pending_payment_order(
  p_order_id uuid,
  p_reason text default 'payment_declined',
  p_razorpay_payment_id text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_order public.orders%rowtype;
  v_so record;
begin
  select * into v_order from public.orders where id = p_order_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;

  if v_order.status <> 'pending_payment' then
    return jsonb_build_object('ok', true, 'already_transitioned', true, 'status', v_order.status);
  end if;

  for v_so in
    select id from public.sub_orders where order_id = v_order.id order by id for update
  loop
    perform private.restore_sub_order_stock(v_so.id);
  end loop;

  update public.sub_orders
  set status = 'cancelled', failure_reason = p_reason, updated_at = now()
  where order_id = v_order.id;

  update public.order_items
  set accepted_qty = 0, packed_qty = 0, handed_over_qty = 0, delivered_qty = 0
  where order_id = v_order.id;

  update public.orders
  set
    status = 'payment_failed',
    failure_reason = p_reason,
    updated_at = now()
  where id = v_order.id;

  update public.payment_transactions
  set
    status = 'failed',
    failure_reason = p_reason,
    razorpay_payment_id = coalesce(p_razorpay_payment_id, razorpay_payment_id)
  where order_id = v_order.id and status = 'created';

  insert into private.order_events (order_id, actor_role, event_type, payload)
  values (v_order.id, 'system', 'payment_failed', jsonb_build_object('reason', p_reason));

  return jsonb_build_object('ok', true, 'order_id', v_order.id, 'status', 'payment_failed');
end;
$$;

grant execute on function public.fail_pending_payment_order(uuid, text, text) to service_role;

-- Customer self-cancellation:
-- Allowed while awaiting_shops OR 15-min no-driver escape hatch (driver_id IS NULL and now() >= driver_escape_hatch_at)
create or replace function public.customer_cancel_order(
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
  v_so record;
  v_already_refunded integer;
  v_refund_total integer;
  v_is_pre_accept boolean;
  v_is_escape_hatch boolean;
  v_reason text;
begin
  if v_uid is null then
    perform private.raise_http_error(401, 'UNAUTHORIZED', 'Authentication required');
  end if;

  v_cached := private.get_idempotent_response(p_request_id, v_uid, 'customer_cancel_order');
  if v_cached is not null then
    return v_cached;
  end if;

  select * into v_order from public.orders where id = p_order_id for update;
  if not found or v_order.customer_id <> v_uid then
    perform private.raise_http_error(404, 'ORDER_NOT_FOUND', 'Order not found');
  end if;

  perform 1 from public.sub_orders where order_id = v_order.id order by id for update;

  v_is_pre_accept := (
    v_order.status = 'awaiting_shops'
    and not exists (
      select 1 from public.sub_orders
      where order_id = v_order.id and status not in ('pending_shop', 'rejected')
    )
  );

  v_is_escape_hatch := (
    v_order.status = 'preparing'
    and v_order.driver_id is null
    and v_order.driver_escape_hatch_at is not null
    and now() >= v_order.driver_escape_hatch_at
    and not exists (
      select 1 from public.sub_orders where order_id = v_order.id and status in ('pending_shop', 'handed_over')
    )
  );

  if not v_is_pre_accept and not v_is_escape_hatch then
    perform private.raise_http_error(
      409,
      'CANCELLATION_NOT_ALLOWED',
      'Order cannot be cancelled once preparation has started',
      jsonb_build_object('current_status', v_order.status)
    );
  end if;

  v_reason := case when v_is_escape_hatch then 'customer_cancelled_no_driver' else 'customer_cancelled' end;

  -- Restore stock ONLY for pre-acceptance pending_shop items (Decision 12 & 21)
  if v_is_pre_accept then
    for v_so in
      select id from public.sub_orders where order_id = v_order.id and status = 'pending_shop' order by id
    loop
      perform private.restore_sub_order_stock(v_so.id);
    end loop;
  end if;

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
    failure_reason = v_reason,
    driver_first_name = null,
    driver_milestone_label = null,
    updated_at = now()
  where order_id = v_order.id and status in ('pending_shop', 'accepted', 'ready_for_pickup');

  delete from public.sub_order_pickup_pins
  where sub_order_id in (select id from public.sub_orders where order_id = v_order.id);

  update public.orders
  set
    status = 'cancelled',
    failure_reason = v_reason,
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
      v_reason,
      'customer_cancel:' || v_order.id::text
    );
  end if;

  insert into private.order_events (order_id, actor_id, actor_role, event_type, payload)
  values (v_order.id, v_uid, 'customer', 'order_cancelled_by_customer', jsonb_build_object('reason', v_reason, 'refund_paise', v_refund_total));

  perform private.sync_driver_views(v_order.id);

  v_cached := jsonb_build_object('ok', true, 'order_id', v_order.id, 'status', 'cancelled', 'refund_paise', v_refund_total);
  perform private.save_idempotent_response(p_request_id, v_uid, 'customer_cancel_order', v_cached);
  return v_cached;
end;
$$;

grant execute on function public.customer_cancel_order(uuid, uuid) to authenticated;
