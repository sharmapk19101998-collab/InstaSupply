-- =============================================================================
-- Migration 0002: Row-Level Security Policies, Least-Privilege Grants & Realtime
-- =============================================================================

-- 1. Enable RLS on all public tables (deny-all by default)
alter table public.profiles enable row level security;
alter table public.customer_profiles enable row level security;
alter table public.shops enable row level security;
alter table public.shop_contacts enable row level security;
alter table public.drivers enable row level security;
alter table public.catalog_items enable row level security;
alter table public.cart_items enable row level security;
alter table public.orders enable row level security;
alter table public.order_customer_contacts enable row level security;
alter table public.order_delivery_pins enable row level security;
alter table public.sub_orders enable row level security;
alter table public.sub_order_pickup_pins enable row level security;
alter table public.order_items enable row level security;
alter table public.driver_jobs enable row level security;
alter table public.driver_pickup_stops enable row level security;
alter table public.driver_manifest_items enable row level security;
alter table public.payment_transactions enable row level security;
alter table public.customer_refund_entries enable row level security;
alter table public.refund_outbox enable row level security;
alter table public.shop_ledger_entries enable row level security;
alter table public.platform_loss_entries enable row level security;
alter table public.order_disputes enable row level security;
alter table public.order_dispute_items enable row level security;

-- 2. Revoke direct write grants from anon & authenticated; Data API is read-only
--    (all writes go through audited RPCs or Edge Functions)
revoke all on all tables in schema public from public, anon, authenticated;
grant usage on schema public to authenticated;

grant select on
  public.profiles,
  public.customer_profiles,
  public.shops,
  public.shop_contacts,
  public.drivers,
  public.catalog_items,
  public.cart_items,
  public.orders,
  public.order_customer_contacts,
  public.order_delivery_pins,
  public.sub_orders,
  public.sub_order_pickup_pins,
  public.order_items,
  public.driver_jobs,
  public.driver_pickup_stops,
  public.driver_manifest_items,
  public.payment_transactions,
  public.customer_refund_entries,
  public.shop_ledger_entries,
  public.order_disputes,
  public.order_dispute_items
to authenticated;

-- -----------------------------------------------------------------------------
-- 3. RLS Policies
-- -----------------------------------------------------------------------------

-- profiles: users read only their own profile
create policy profiles_select_own on public.profiles
  for select to authenticated
  using ((select auth.uid()) = id);

-- customer_profiles: customer reads own profile only
create policy customer_profiles_select_own on public.customer_profiles
  for select to authenticated
  using ((select auth.uid()) = user_id);

-- shops: any authenticated user (customers browsing, shops viewing own) reads non-sensitive shop info
create policy shops_select_authenticated on public.shops
  for select to authenticated
  using (true);

-- shop_contacts: only shop owner OR assigned driver in driver_assigned for a non-rejected stop
create policy shop_contacts_select_owner_or_driver on public.shop_contacts
  for select to authenticated
  using (
    exists (
      select 1 from public.shops s
      where s.id = shop_contacts.shop_id
        and s.owner_id = (select auth.uid())
    )
    or exists (
      select 1
      from public.driver_pickup_stops dps
      join public.driver_jobs dj on dj.order_id = dps.order_id
      where dps.shop_id = shop_contacts.shop_id
        and dj.driver_id = (select auth.uid())
        and dj.status = 'driver_assigned'
        and dps.sub_order_status not in ('rejected', 'cancelled')
    )
  );

-- drivers: driver reads own row only
create policy drivers_select_own on public.drivers
  for select to authenticated
  using ((select auth.uid()) = user_id);

-- catalog_items: authenticated users can browse active items (or shop owner sees all own items)
create policy catalog_items_select_authenticated on public.catalog_items
  for select to authenticated
  using (
    is_active = true
    or exists (
      select 1 from public.shops s
      where s.id = catalog_items.shop_id
        and s.owner_id = (select auth.uid())
    )
  );

-- cart_items: customer reads only own cart
create policy cart_items_select_own on public.cart_items
  for select to authenticated
  using ((select auth.uid()) = customer_id);

-- orders: ONLY owning customer can read orders (shops & drivers are completely blocked)
create policy orders_select_customer_own on public.orders
  for select to authenticated
  using ((select auth.uid()) = customer_id);

-- order_customer_contacts: owning customer OR assigned driver strictly during out_for_delivery
create policy order_customer_contacts_select on public.order_customer_contacts
  for select to authenticated
  using (
    (select auth.uid()) = customer_id
    or exists (
      select 1 from public.driver_jobs dj
      where dj.order_id = order_customer_contacts.order_id
        and dj.driver_id = (select auth.uid())
        and dj.status = 'out_for_delivery'
    )
  );

-- order_delivery_pins: ONLY owning customer, strictly during out_for_delivery
create policy order_delivery_pins_select_customer on public.order_delivery_pins
  for select to authenticated
  using (
    (select auth.uid()) = customer_id
    and exists (
      select 1 from public.orders o
      where o.id = order_delivery_pins.order_id
        and o.customer_id = (select auth.uid())
        and o.status = 'out_for_delivery'
    )
  );

-- sub_orders: owning customer OR owning shop (once past pending_payment / payment_failed)
create policy sub_orders_select_customer_or_shop on public.sub_orders
  for select to authenticated
  using (
    exists (
      select 1 from public.orders o
      where o.id = sub_orders.order_id
        and o.customer_id = (select auth.uid())
    )
    or (
      sub_orders.status not in ('pending_payment', 'payment_failed')
      and exists (
        select 1 from public.shops s
        where s.id = sub_orders.shop_id
          and s.owner_id = (select auth.uid())
      )
    )
  );

-- sub_order_pickup_pins: ONLY owning shop, strictly while ready_for_pickup
create policy sub_order_pickup_pins_select_shop on public.sub_order_pickup_pins
  for select to authenticated
  using (
    exists (
      select 1
      from public.sub_orders so
      join public.shops s on s.id = so.shop_id
      where so.id = sub_order_pickup_pins.sub_order_id
        and s.owner_id = (select auth.uid())
        and so.status = 'ready_for_pickup'
    )
  );

-- order_items: owning customer OR owning shop (once sub-order past pending_payment / payment_failed)
create policy order_items_select_customer_or_shop on public.order_items
  for select to authenticated
  using (
    exists (
      select 1 from public.orders o
      where o.id = order_items.order_id
        and o.customer_id = (select auth.uid())
    )
    or exists (
      select 1
      from public.sub_orders so
      join public.shops s on s.id = so.shop_id
      where so.id = order_items.sub_order_id
        and s.owner_id = (select auth.uid())
        and so.status not in ('pending_payment', 'payment_failed')
    )
  );

-- driver_jobs: online non-excluded drivers see unclaimed 'preparing' feed; assigned driver sees own jobs
create policy driver_jobs_select_driver on public.driver_jobs
  for select to authenticated
  using (
    driver_id = (select auth.uid())
    or (
      status = 'preparing'
      and driver_id is null
      and not ((select auth.uid()) = any(excluded_driver_ids))
      and exists (
        select 1 from public.drivers d
        where d.user_id = (select auth.uid())
          and d.is_online = true
      )
    )
  );

-- driver_pickup_stops: assigned driver ONLY during active statuses, non-rejected/cancelled stops
create policy driver_pickup_stops_select_active_driver on public.driver_pickup_stops
  for select to authenticated
  using (
    sub_order_status not in ('rejected', 'cancelled')
    and exists (
      select 1 from public.driver_jobs dj
      where dj.order_id = driver_pickup_stops.order_id
        and dj.driver_id = (select auth.uid())
        and dj.status in ('driver_assigned', 'out_for_delivery')
    )
  );

-- driver_manifest_items: assigned driver ONLY during active statuses, non-rejected/cancelled stops
create policy driver_manifest_items_select_active_driver on public.driver_manifest_items
  for select to authenticated
  using (
    exists (
      select 1 from public.driver_jobs dj
      where dj.order_id = driver_manifest_items.order_id
        and dj.driver_id = (select auth.uid())
        and dj.status in ('driver_assigned', 'out_for_delivery')
    )
    and exists (
      select 1 from public.driver_pickup_stops dps
      where dps.sub_order_id = driver_manifest_items.sub_order_id
        and dps.sub_order_status not in ('rejected', 'cancelled')
    )
  );

-- payment_transactions & customer_refund_entries: ONLY owning customer
create policy payment_transactions_select_customer on public.payment_transactions
  for select to authenticated
  using ((select auth.uid()) = customer_id);

create policy customer_refund_entries_select_customer on public.customer_refund_entries
  for select to authenticated
  using ((select auth.uid()) = customer_id);

-- shop_ledger_entries: ONLY owning shop
create policy shop_ledger_entries_select_shop on public.shop_ledger_entries
  for select to authenticated
  using (
    exists (
      select 1 from public.shops s
      where s.id = shop_ledger_entries.shop_id
        and s.owner_id = (select auth.uid())
    )
  );

-- refund_outbox & platform_loss_entries: NO policies for authenticated/anon (service_role only)

-- order_disputes & order_dispute_items: ONLY owning customer
create policy order_disputes_select_customer on public.order_disputes
  for select to authenticated
  using ((select auth.uid()) = customer_id);

create policy order_dispute_items_select_customer on public.order_dispute_items
  for select to authenticated
  using (
    exists (
      select 1 from public.order_disputes od
      where od.id = order_dispute_items.dispute_id
        and od.customer_id = (select auth.uid())
    )
  );

-- -----------------------------------------------------------------------------
-- 4. Storage RLS for 'dispute-evidence' private bucket
-- Path convention: <customer_uid>/<order_id>/<filename>
-- -----------------------------------------------------------------------------

create policy dispute_evidence_insert_customer on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'dispute-evidence'
    and (storage.foldername(name))[1] = (select auth.uid()::text)
    and exists (
      select 1 from public.orders o
      where o.id::text = (storage.foldername(name))[2]
        and o.customer_id = (select auth.uid())
        and o.status = 'delivered'
    )
  );

create policy dispute_evidence_select_customer on storage.objects
  for select to authenticated
  using (
    bucket_id = 'dispute-evidence'
    and (storage.foldername(name))[1] = (select auth.uid()::text)
  );

-- -----------------------------------------------------------------------------
-- 5. Realtime Publication
-- -----------------------------------------------------------------------------

alter publication supabase_realtime add table
  public.shops,
  public.catalog_items,
  public.cart_items,
  public.orders,
  public.order_customer_contacts,
  public.order_delivery_pins,
  public.sub_orders,
  public.sub_order_pickup_pins,
  public.order_items,
  public.driver_jobs,
  public.driver_pickup_stops,
  public.driver_manifest_items,
  public.payment_transactions,
  public.customer_refund_entries,
  public.shop_ledger_entries,
  public.order_disputes;
