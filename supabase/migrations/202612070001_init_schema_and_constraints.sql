-- =============================================================================
-- Migration 0001: Core Schema, Constraints, Indexes, and Storage Bucket
-- InstaSupply Local Multi-Merchant Marketplace
-- =============================================================================

create extension if not exists pgcrypto with schema extensions;

-- Private schema for secrets, internal flags, audit trail, and idempotency
create schema if not exists private;
revoke all on schema private from public, anon, authenticated;

-- -----------------------------------------------------------------------------
-- 1. Identity, Profiles, Shops & Drivers
-- -----------------------------------------------------------------------------

create table public.profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  role text not null check (role in ('customer', 'shop', 'driver')),
  full_name text not null,
  first_name text not null,
  phone text not null,
  created_at timestamptz not null default now()
);

create table public.customer_profiles (
  user_id uuid primary key references public.profiles(id) on delete cascade,
  neighborhood text not null,
  full_address text not null,
  abuse_strikes integer not null default 0 check (abuse_strikes >= 0),
  is_blocked boolean generated always as (abuse_strikes >= 3) stored,
  dispute_auto_approval_disabled boolean generated always as (abuse_strikes >= 1) stored,
  created_at timestamptz not null default now()
);

create table public.shops (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null unique references public.profiles(id) on delete cascade,
  name text not null,
  category text not null,
  address text not null,
  neighborhood text not null,
  is_open boolean not null default true,
  created_at timestamptz not null default now()
);

-- Shop phone isolated from customers; only shop owner & assigned active driver read
create table public.shop_contacts (
  shop_id uuid primary key references public.shops(id) on delete cascade,
  phone text not null
);

create table public.drivers (
  user_id uuid primary key references public.profiles(id) on delete cascade,
  is_online boolean not null default true,
  updated_at timestamptz not null default now()
);

-- -----------------------------------------------------------------------------
-- 2. Catalog & Customer Cart
-- -----------------------------------------------------------------------------

create table public.catalog_items (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references public.shops(id) on delete cascade,
  name text not null,
  price_paise integer not null check (price_paise > 0),
  stock_qty integer not null check (stock_qty >= 0),
  is_active boolean not null default true,
  updated_at timestamptz not null default now()
);
create index catalog_items_shop_id_idx on public.catalog_items (shop_id);

create table public.cart_items (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.customer_profiles(user_id) on delete cascade,
  catalog_item_id uuid not null references public.catalog_items(id) on delete cascade,
  quantity integer not null check (quantity > 0),
  updated_at timestamptz not null default now(),
  unique (customer_id, catalog_item_id)
);
create index cart_items_customer_id_idx on public.cart_items (customer_id);

-- -----------------------------------------------------------------------------
-- 3. Orders, Sub-Orders, Line Items, & Isolation Projections
-- -----------------------------------------------------------------------------

create table public.orders (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references public.customer_profiles(user_id) on delete restrict,
  driver_id uuid references public.drivers(user_id) on delete restrict,
  status text not null check (status in (
    'pending_payment',
    'awaiting_shops',
    'preparing',
    'driver_assigned',
    'out_for_delivery',
    'delivered',
    'payment_failed',
    'cancelled',
    'delivery_failed'
  )),
  failure_reason text,
  delivery_neighborhood text not null,
  delivery_fee_paise integer not null default 5000 check (delivery_fee_paise = 5000),
  delivery_fee_refunded boolean not null default false,
  initial_items_paise integer not null check (initial_items_paise > 0),
  initial_total_paise integer not null check (initial_total_paise = initial_items_paise + delivery_fee_paise),
  captured_paise integer not null default 0 check (captured_paise >= 0),
  razorpay_order_id text unique,
  razorpay_payment_id text unique,
  driver_milestone text check (driver_milestone in (
    'heading_to_shops',
    'arrived_at_shop',
    'out_for_delivery',
    'arrived_at_door'
  )),
  driver_first_name text,
  driver_contact_phone text,
  excluded_driver_ids uuid[] not null default '{}',
  reassignment_count integer not null default 0 check (reassignment_count >= 0 and reassignment_count <= 2),
  payment_expires_at timestamptz not null,
  paid_at timestamptz,
  initial_dispatch_at timestamptz,
  driver_assign_deadline_at timestamptz,
  driver_escape_hatch_at timestamptz,
  driver_claimed_at timestamptz,
  last_driver_activity_at timestamptz,
  arrived_at_customer timestamptz,
  customer_wait_deadline_at timestamptz,
  delivered_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index orders_customer_id_idx on public.orders (customer_id, created_at desc);
create index orders_driver_id_idx on public.orders (driver_id) where driver_id is not null;
create index orders_status_idx on public.orders (status);

-- DB-enforced constraint: max 1 active delivery per driver
create unique index orders_one_active_per_driver_uidx
  on public.orders (driver_id)
  where driver_id is not null and status in ('driver_assigned', 'out_for_delivery');

-- Customer PII isolated from shops and locked from drivers until out_for_delivery
create table public.order_customer_contacts (
  order_id uuid primary key references public.orders(id) on delete cascade,
  customer_id uuid not null references public.customer_profiles(user_id) on delete restrict,
  customer_first_name text not null,
  delivery_address text not null,
  customer_phone text not null
);

-- Customer-only 4-digit delivery PIN (readable only during out_for_delivery)
create table public.order_delivery_pins (
  order_id uuid primary key references public.orders(id) on delete cascade,
  customer_id uuid not null references public.customer_profiles(user_id) on delete restrict,
  delivery_pin char(4) not null check (delivery_pin ~ '^[0-9]{4}$'),
  created_at timestamptz not null default now()
);

create table public.sub_orders (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders(id) on delete cascade,
  shop_id uuid not null references public.shops(id) on delete restrict,
  status text not null check (status in (
    'pending_payment',
    'pending_shop',
    'accepted',
    'ready_for_pickup',
    'handed_over',
    'rejected',
    'cancelled'
  )),
  failure_reason text,
  manifest_version integer not null default 1 check (manifest_version >= 1),
  customer_first_name text not null,
  driver_first_name text,
  driver_milestone_label text,
  handoff_mismatch_flagged boolean not null default false,
  handoff_mismatch_note text,
  accept_deadline_at timestamptz,
  prep_target_at timestamptz,
  accepted_at timestamptz,
  ready_at timestamptz,
  arrived_at timestamptz,
  handed_over_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (order_id, shop_id)
);

create index sub_orders_order_id_idx on public.sub_orders (order_id);
create index sub_orders_shop_id_idx on public.sub_orders (shop_id, created_at desc);

-- Shop-only 4-digit pickup PIN bound to manifest_version (readable only in ready_for_pickup)
create table public.sub_order_pickup_pins (
  sub_order_id uuid primary key references public.sub_orders(id) on delete cascade,
  shop_id uuid not null references public.shops(id) on delete restrict,
  pickup_pin char(4) not null check (pickup_pin ~ '^[0-9]{4}$'),
  manifest_version integer not null check (manifest_version >= 1),
  created_at timestamptz not null default now()
);

create table public.order_items (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders(id) on delete cascade,
  sub_order_id uuid not null references public.sub_orders(id) on delete cascade,
  shop_id uuid not null references public.shops(id) on delete restrict,
  catalog_item_id uuid not null references public.catalog_items(id) on delete restrict,
  item_name text not null,
  unit_price_at_checkout integer not null check (unit_price_at_checkout > 0),
  ordered_qty integer not null check (ordered_qty > 0),
  accepted_qty integer check (accepted_qty is null or (accepted_qty >= 0 and accepted_qty <= ordered_qty)),
  packed_qty integer check (packed_qty is null or (accepted_qty is not null and packed_qty >= 0 and packed_qty <= accepted_qty)),
  handed_over_qty integer check (handed_over_qty is null or (packed_qty is not null and handed_over_qty >= 0 and handed_over_qty <= packed_qty)),
  delivered_qty integer check (delivered_qty is null or (handed_over_qty is not null and delivered_qty >= 0 and delivered_qty <= handed_over_qty)),
  refunded_qty integer not null default 0 check (refunded_qty >= 0 and refunded_qty <= ordered_qty),
  delivery_issue_reason text check (delivery_issue_reason is null or delivery_issue_reason in ('damaged_in_transit', 'lost_in_transit', 'wrong_item_delivered')),
  created_at timestamptz not null default now(),
  unique (sub_order_id, catalog_item_id)
);

create index order_items_order_id_idx on public.order_items (order_id);
create index order_items_sub_order_id_idx on public.order_items (sub_order_id);

-- Driver-scoped projections (strictly strips unit prices, totals, rejected shops, & post-terminal PII)
create table public.driver_jobs (
  order_id uuid primary key references public.orders(id) on delete cascade,
  driver_id uuid references public.drivers(user_id) on delete restrict,
  status text not null check (status in (
    'preparing',
    'driver_assigned',
    'out_for_delivery',
    'delivered',
    'cancelled',
    'delivery_failed'
  )),
  delivery_neighborhood text not null,
  stop_count integer not null check (stop_count >= 0),
  total_item_count integer not null check (total_item_count >= 0),
  delivery_fee_paise integer not null default 5000 check (delivery_fee_paise = 5000),
  driver_fee_paise integer not null default 0 check (driver_fee_paise in (0, 5000)),
  shop_names_summary jsonb not null default '[]'::jsonb,
  excluded_driver_ids uuid[] not null default '{}',
  driver_assign_deadline_at timestamptz,
  arrived_at_customer timestamptz,
  customer_wait_deadline_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index driver_jobs_feed_idx on public.driver_jobs (status) where driver_id is null;
create index driver_jobs_driver_idx on public.driver_jobs (driver_id, created_at desc) where driver_id is not null;

create table public.driver_pickup_stops (
  sub_order_id uuid primary key references public.sub_orders(id) on delete cascade,
  order_id uuid not null references public.orders(id) on delete cascade,
  shop_id uuid not null references public.shops(id) on delete restrict,
  shop_name text not null,
  shop_address text not null,
  sub_order_status text not null,
  manifest_version integer not null,
  handoff_mismatch_flagged boolean not null default false,
  arrived_at timestamptz
);
create index driver_pickup_stops_order_idx on public.driver_pickup_stops (order_id);

create table public.driver_manifest_items (
  order_item_id uuid primary key references public.order_items(id) on delete cascade,
  order_id uuid not null references public.orders(id) on delete cascade,
  sub_order_id uuid not null references public.sub_orders(id) on delete cascade,
  shop_id uuid not null references public.shops(id) on delete restrict,
  item_name text not null,
  accepted_qty integer,
  packed_qty integer,
  handed_over_qty integer,
  delivered_qty integer
);
create index driver_manifest_items_order_idx on public.driver_manifest_items (order_id);

-- -----------------------------------------------------------------------------
-- 4. Financial Ledgers, Refund Outbox, Disputes & Audit Logs
-- -----------------------------------------------------------------------------

create table public.payment_transactions (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders(id) on delete cascade,
  customer_id uuid not null references public.customer_profiles(user_id) on delete restrict,
  razorpay_order_id text not null,
  razorpay_payment_id text unique,
  amount_paise integer not null check (amount_paise > 0),
  currency text not null default 'INR' check (currency = 'INR'),
  status text not null check (status in ('created', 'captured', 'failed', 'late_refunded')),
  failure_reason text,
  captured_at timestamptz,
  created_at timestamptz not null default now()
);
create index payment_transactions_order_idx on public.payment_transactions (order_id);

create table public.customer_refund_entries (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders(id) on delete cascade,
  sub_order_id uuid references public.sub_orders(id) on delete restrict,
  dispute_id uuid,
  customer_id uuid not null references public.customer_profiles(user_id) on delete restrict,
  amount_paise integer not null check (amount_paise > 0),
  includes_delivery_fee boolean not null default false,
  reason text not null,
  provider_status text not null default 'pending' check (provider_status in ('pending', 'processed', 'failed_manual')),
  razorpay_refund_id text unique,
  idempotency_key text not null unique,
  created_at timestamptz not null default now(),
  processed_at timestamptz
);
create index customer_refund_entries_order_idx on public.customer_refund_entries (order_id, created_at);

create table public.refund_outbox (
  id uuid primary key default gen_random_uuid(),
  refund_entry_id uuid not null unique references public.customer_refund_entries(id) on delete cascade,
  order_id uuid not null references public.orders(id) on delete cascade,
  razorpay_payment_id text not null,
  amount_paise integer not null check (amount_paise > 0),
  idempotency_key text not null unique,
  status text not null default 'pending' check (status in ('pending', 'retry_scheduled', 'succeeded', 'needs_manual_action')),
  attempts integer not null default 0 check (attempts >= 0),
  max_attempts integer not null default 6,
  next_retry_at timestamptz not null default now(),
  last_error text,
  razorpay_refund_id text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index refund_outbox_pending_idx on public.refund_outbox (next_retry_at)
  where status in ('pending', 'retry_scheduled');

-- Immutable shop earnings ledger (locked strictly at handed_over)
create table public.shop_ledger_entries (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders(id) on delete cascade,
  sub_order_id uuid not null unique references public.sub_orders(id) on delete restrict,
  shop_id uuid not null references public.shops(id) on delete restrict,
  gross_handed_over_paise integer not null check (gross_handed_over_paise > 0),
  platform_fee_paise integer not null check (platform_fee_paise >= 0),
  shop_net_owed_paise integer not null check (shop_net_owed_paise > 0),
  created_at timestamptz not null default now(),
  check (gross_handed_over_paise = platform_fee_paise + shop_net_owed_paise)
);
create index shop_ledger_entries_shop_idx on public.shop_ledger_entries (shop_id, created_at desc);

-- Platform loss ledger (hidden from customer, shop, and driver via RLS)
create table public.platform_loss_entries (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders(id) on delete cascade,
  sub_order_id uuid references public.sub_orders(id) on delete restrict,
  dispute_id uuid,
  driver_id uuid references public.drivers(user_id) on delete restrict,
  amount_paise integer not null check (amount_paise > 0),
  reason text not null,
  created_at timestamptz not null default now()
);
create index platform_loss_entries_order_idx on public.platform_loss_entries (order_id);

-- Post-delivery consolidated disputes (1 per order, <= 2h of delivered_at)
create table public.order_disputes (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null unique references public.orders(id) on delete cascade,
  customer_id uuid not null references public.customer_profiles(user_id) on delete restrict,
  status text not null check (status in ('submitted', 'under_review', 'approved', 'rejected')),
  is_full_order_claim boolean not null default false,
  customer_note text not null default '',
  photo_paths text[] not null default '{}',
  reviewer_note text,
  refund_amount_paise integer not null default 0 check (refund_amount_paise >= 0),
  includes_delivery_fee boolean not null default false,
  created_at timestamptz not null default now(),
  resolved_at timestamptz
);

create table public.order_dispute_items (
  id uuid primary key default gen_random_uuid(),
  dispute_id uuid not null references public.order_disputes(id) on delete cascade,
  order_item_id uuid not null references public.order_items(id) on delete cascade,
  issue_type text not null check (issue_type in ('missing', 'damaged', 'wrong_item')),
  disputed_qty integer not null check (disputed_qty > 0),
  unique (dispute_id, order_item_id)
);

-- Link customer_refund_entries.dispute_id & platform_loss_entries.dispute_id
alter table public.customer_refund_entries
  add constraint customer_refund_entries_dispute_fkey
  foreign key (dispute_id) references public.order_disputes(id) on delete restrict;

alter table public.platform_loss_entries
  add constraint platform_loss_entries_dispute_fkey
  foreign key (dispute_id) references public.order_disputes(id) on delete restrict;

-- Internal private audit & operations tables (never exposed via Data API)
create table private.order_events (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders(id) on delete cascade,
  sub_order_id uuid references public.sub_orders(id) on delete cascade,
  actor_id uuid,
  actor_role text,
  event_type text not null,
  payload jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index order_events_order_idx on private.order_events (order_id, created_at);

create table private.ops_audit_flags (
  id uuid primary key default gen_random_uuid(),
  flag_type text not null check (flag_type in ('shop_pack_issue', 'driver_delivery_issue', 'refund_manual_escalation', 'driver_mid_route_custody')),
  order_id uuid not null references public.orders(id) on delete cascade,
  sub_order_id uuid references public.sub_orders(id) on delete cascade,
  shop_id uuid references public.shops(id) on delete cascade,
  driver_id uuid references public.drivers(user_id) on delete cascade,
  order_item_id uuid references public.order_items(id) on delete cascade,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create table private.rpc_idempotency (
  request_id uuid not null,
  actor_id uuid not null,
  rpc_name text not null,
  response jsonb not null,
  created_at timestamptz not null default now(),
  primary key (request_id, actor_id, rpc_name)
);

create table private.processed_webhooks (
  event_id text primary key,
  event_type text not null,
  payload jsonb not null default '{}'::jsonb,
  processed_at timestamptz not null default now()
);

-- -----------------------------------------------------------------------------
-- 5. Storage Bucket for Private Post-Delivery Dispute Photos
-- -----------------------------------------------------------------------------

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'dispute-evidence',
  'dispute-evidence',
  false,
  5242880,
  array['image/jpeg', 'image/png', 'image/webp']
)
on conflict (id) do nothing;
