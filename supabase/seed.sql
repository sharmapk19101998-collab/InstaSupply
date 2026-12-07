-- =============================================================================
-- Seed Data: 2 Customers, 3 Shops (15 Catalog Items), 2 Drivers
-- Password for all 7 test accounts: Test@1234
-- Delivery zone: Indiranagar, Bengaluru
-- =============================================================================

do $$
declare
  v_pw_hash text := extensions.crypt('Test@1234', extensions.gen_salt('bf'));

  v_c1 uuid := '11111111-1111-4111-8111-111111111101';
  v_c2 uuid := '11111111-1111-4111-8111-111111111102';

  v_s1_user uuid := '22222222-2222-4222-8222-222222222201';
  v_s2_user uuid := '22222222-2222-4222-8222-222222222202';
  v_s3_user uuid := '22222222-2222-4222-8222-222222222203';

  v_d1 uuid := '33333333-3333-4333-8333-333333333301';
  v_d2 uuid := '33333333-3333-4333-8333-333333333302';

  v_shop_grocery uuid := '44444444-4444-4444-8444-444444444401';
  v_shop_pharmacy uuid := '44444444-4444-4444-8444-444444444402';
  v_shop_pet uuid := '44444444-4444-4444-8444-444444444403';

  v_u record;
begin
  for v_u in
    select * from (values
      (v_c1,      'customer1@localmarket.test',     'customer', 'Aarav Mehta'),
      (v_c2,      'customer2@localmarket.test',     'customer', 'Priya Nair'),
      (v_s1_user, 'shop.grocery@localmarket.test',  'shop',     'FreshBasket Groceries'),
      (v_s2_user, 'shop.pharmacy@localmarket.test', 'shop',     'CarePlus Pharmacy'),
      (v_s3_user, 'shop.pet@localmarket.test',      'shop',     'Paws & Whiskers Pet Store'),
      (v_d1,      'driver1@localmarket.test',       'driver',   'Vikram Rao'),
      (v_d2,      'driver2@localmarket.test',       'driver',   'Suresh Gowda')
    ) as t(uid, email, role, full_name)
  loop
    insert into auth.users (
      id,
      instance_id,
      aud,
      role,
      email,
      encrypted_password,
      email_confirmed_at,
      raw_app_meta_data,
      raw_user_meta_data,
      created_at,
      updated_at,
      confirmation_token,
      email_change,
      email_change_token_new,
      recovery_token
    )
    values (
      v_u.uid,
      '00000000-0000-0000-0000-000000000000',
      'authenticated',
      'authenticated',
      v_u.email,
      v_pw_hash,
      now(),
      jsonb_build_object('provider', 'email', 'providers', array['email'], 'role', v_u.role),
      jsonb_build_object('full_name', v_u.full_name),
      now(),
      now(),
      '',
      '',
      '',
      ''
    )
    on conflict (id) do nothing;

    insert into auth.identities (
      id,
      user_id,
      provider_id,
      identity_data,
      provider,
      last_sign_in_at,
      created_at,
      updated_at
    )
    values (
      v_u.uid,
      v_u.uid,
      v_u.email,
      jsonb_build_object('sub', v_u.uid::text, 'email', v_u.email),
      'email',
      now(),
      now(),
      now()
    )
    on conflict (provider, provider_id) do nothing;
  end loop;

  -- Profiles
  insert into public.profiles (id, role, full_name, first_name, phone) values
    (v_c1,      'customer', 'Aarav Mehta',               'Aarav',      '+91 98000 10001'),
    (v_c2,      'customer', 'Priya Nair',                'Priya',      '+91 98000 10002'),
    (v_s1_user, 'shop',     'FreshBasket Groceries',     'FreshBasket','+91 98000 20001'),
    (v_s2_user, 'shop',     'CarePlus Pharmacy',         'CarePlus',   '+91 98000 20002'),
    (v_s3_user, 'shop',     'Paws & Whiskers Pet Store', 'Paws',       '+91 98000 20003'),
    (v_d1,      'driver',   'Vikram Rao',                'Vikram',     '+91 98000 30001'),
    (v_d2,      'driver',   'Suresh Gowda',              'Suresh',     '+91 98000 30002')
  on conflict (id) do update set
    role = excluded.role,
    full_name = excluded.full_name,
    first_name = excluded.first_name,
    phone = excluded.phone;

  -- Customers
  insert into public.customer_profiles (user_id, neighborhood, full_address) values
    (v_c1, 'HAL 2nd Stage, Indiranagar',  'Flat 304, Palm Grove Residency, 12th Main, HAL 2nd Stage, Indiranagar, Bengaluru 560038'),
    (v_c2, 'Defence Colony, Indiranagar', 'No. 18, 2nd Floor, 6th Cross, Defence Colony, Indiranagar, Bengaluru 560038')
  on conflict (user_id) do update set
    neighborhood = excluded.neighborhood,
    full_address = excluded.full_address;

  -- Shops
  insert into public.shops (id, owner_id, name, category, address, neighborhood, is_open) values
    (v_shop_grocery,  v_s1_user, 'FreshBasket Groceries',     'Grocery',      'Shop 4, Ground Floor, 100 Feet Road, Near CMH Junction, Indiranagar, Bengaluru 560038', 'Indiranagar', true),
    (v_shop_pharmacy, v_s2_user, 'CarePlus Pharmacy',         'Pharmacy',     '#22, 12th Main Road, Opp. ESI Hospital, Indiranagar, Bengaluru 560038',               'Indiranagar', true),
    (v_shop_pet,      v_s3_user, 'Paws & Whiskers Pet Store', 'Pet Supplies', 'No. 9, 80 Feet Road, Michael Palaya, Indiranagar, Bengaluru 560038',                  'Indiranagar', true)
  on conflict (id) do update set
    name = excluded.name,
    category = excluded.category,
    address = excluded.address,
    neighborhood = excluded.neighborhood,
    is_open = excluded.is_open;

  insert into public.shop_contacts (shop_id, phone) values
    (v_shop_grocery,  '+91 98000 20001'),
    (v_shop_pharmacy, '+91 98000 20002'),
    (v_shop_pet,      '+91 98000 20003')
  on conflict (shop_id) do update set phone = excluded.phone;

  -- Drivers
  insert into public.drivers (user_id, is_online) values
    (v_d1, true),
    (v_d2, true)
  on conflict (user_id) do update set is_online = excluded.is_online;

  -- Catalog Items (15 items across 3 shops)
  insert into public.catalog_items (id, shop_id, name, price_paise, stock_qty, is_active) values
    -- FreshBasket Groceries
    ('55555555-5555-4555-8555-555555555101', v_shop_grocery, 'Full Cream Milk (1L)',             6600,  20, true),
    ('55555555-5555-4555-8555-555555555102', v_shop_grocery, 'Whole Wheat Bread (400g)',         4500,  15, true),
    ('55555555-5555-4555-8555-555555555103', v_shop_grocery, 'Farm Fresh Eggs (6-pack)',         7200,  12, true),
    ('55555555-5555-4555-8555-555555555104', v_shop_grocery, 'Alphonso Mango Box (1kg)',        34900,   2, true),
    ('55555555-5555-4555-8555-555555555105', v_shop_grocery, 'Cold-Pressed Groundnut Oil (1L)', 28000,   0, true),

    -- CarePlus Pharmacy
    ('55555555-5555-4555-8555-555555555201', v_shop_pharmacy, 'Paracetamol 500mg (15 tabs)',       3200, 30, true),
    ('55555555-5555-4555-8555-555555555202', v_shop_pharmacy, 'ORS Electrolyte Pack (4 sachets)',  8400, 20, true),
    ('55555555-5555-4555-8555-555555555203', v_shop_pharmacy, 'Antiseptic Liquid (250ml)',        14500, 10, true),
    ('55555555-5555-4555-8555-555555555204', v_shop_pharmacy, 'Digital Thermometer',              24900,  2, true),
    ('55555555-5555-4555-8555-555555555205', v_shop_pharmacy, 'Adhesive Bandages (Box of 20)',     6000,  0, true),

    -- Paws & Whiskers Pet Store
    ('55555555-5555-4555-8555-555555555301', v_shop_pet, 'Dry Dog Food Chicken & Rice (1.2kg)', 38000, 10, true),
    ('55555555-5555-4555-8555-555555555302', v_shop_pet, 'Cat Wet Food Tuna (Pack of 4)',       19900, 14, true),
    ('55555555-5555-4555-8555-555555555303', v_shop_pet, 'Oatmeal Pet Shampoo (200ml)',         26500,  8, true),
    ('55555555-5555-4555-8555-555555555304', v_shop_pet, 'Squeaky Rubber Chew Toy',             14900,  1, true),
    ('55555555-5555-4555-8555-555555555305', v_shop_pet, 'Nylon Reflective Dog Leash',          32000,  5, true)
  on conflict (id) do update set
    name = excluded.name,
    price_paise = excluded.price_paise,
    stock_qty = excluded.stock_qty,
    is_active = excluded.is_active;
end $$;
