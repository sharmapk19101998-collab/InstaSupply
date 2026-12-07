export type UserRole = 'customer' | 'shop' | 'driver';

export interface Profile {
  id: string;
  role: UserRole;
  full_name: string;
  first_name: string;
  phone: string;
}

export interface CustomerProfile {
  user_id: string;
  neighborhood: string;
  full_address: string;
  abuse_strikes: number;
  is_blocked: boolean;
  dispute_auto_approval_disabled: boolean;
}

export interface Shop {
  id: string;
  owner_id: string;
  name: string;
  category: string;
  address: string;
  neighborhood: string;
  is_open: boolean;
}

export interface CatalogItem {
  id: string;
  shop_id: string;
  name: string;
  price_paise: number;
  stock_qty: number;
  is_active: boolean;
}

export interface CartItemRow {
  id: string;
  customer_id: string;
  catalog_item_id: string;
  quantity: number;
}

export type OrderStatus =
  | 'pending_payment'
  | 'awaiting_shops'
  | 'preparing'
  | 'driver_assigned'
  | 'out_for_delivery'
  | 'delivered'
  | 'payment_failed'
  | 'cancelled'
  | 'delivery_failed';

export type SubOrderStatus =
  | 'pending_payment'
  | 'pending_shop'
  | 'accepted'
  | 'ready_for_pickup'
  | 'handed_over'
  | 'rejected'
  | 'cancelled';

export interface CustomerOrder {
  id: string;
  customer_id: string;
  driver_id: string | null;
  status: OrderStatus;
  failure_reason: string | null;
  delivery_neighborhood: string;
  delivery_fee_paise: number;
  delivery_fee_refunded: boolean;
  initial_items_paise: number;
  initial_total_paise: number;
  captured_paise: number;
  razorpay_order_id: string | null;
  razorpay_payment_id: string | null;
  driver_milestone: string | null;
  driver_first_name: string | null;
  driver_contact_phone: string | null;
  payment_expires_at: string;
  paid_at: string | null;
  driver_assign_deadline_at: string | null;
  driver_escape_hatch_at: string | null;
  arrived_at_customer: string | null;
  customer_wait_deadline_at: string | null;
  delivered_at: string | null;
  created_at: string;
}

export interface SubOrder {
  id: string;
  order_id: string;
  shop_id: string;
  status: SubOrderStatus;
  failure_reason: string | null;
  manifest_version: number;
  customer_first_name: string;
  driver_first_name: string | null;
  driver_milestone_label: string | null;
  handoff_mismatch_flagged: boolean;
  handoff_mismatch_note: string | null;
  accept_deadline_at: string | null;
  prep_target_at: string | null;
  accepted_at: string | null;
  ready_at: string | null;
  arrived_at: string | null;
  handed_over_at: string | null;
  created_at: string;
}

export interface OrderItem {
  id: string;
  order_id: string;
  sub_order_id: string;
  shop_id: string;
  catalog_item_id: string;
  item_name: string;
  unit_price_at_checkout: number;
  ordered_qty: number;
  accepted_qty: number | null;
  packed_qty: number | null;
  handed_over_qty: number | null;
  delivered_qty: number | null;
  refunded_qty: number;
  delivery_issue_reason: string | null;
}

export interface CustomerRefundEntry {
  id: string;
  order_id: string;
  sub_order_id: string | null;
  dispute_id: string | null;
  amount_paise: number;
  includes_delivery_fee: boolean;
  reason: string;
  provider_status: 'pending' | 'processed' | 'failed_manual';
  razorpay_refund_id: string | null;
  created_at: string;
  processed_at: string | null;
}

export interface ShopLedgerEntry {
  id: string;
  order_id: string;
  sub_order_id: string;
  shop_id: string;
  gross_handed_over_paise: number;
  platform_fee_paise: number;
  shop_net_owed_paise: number;
  created_at: string;
}

export interface DriverJob {
  order_id: string;
  driver_id: string | null;
  status: 'preparing' | 'driver_assigned' | 'out_for_delivery' | 'delivered' | 'cancelled' | 'delivery_failed';
  delivery_neighborhood: string;
  stop_count: number;
  total_item_count: number;
  delivery_fee_paise: number;
  driver_fee_paise: number;
  shop_names_summary: Array<{ shop_id: string; name: string; address?: string }>;
  driver_assign_deadline_at: string | null;
  arrived_at_customer: string | null;
  customer_wait_deadline_at: string | null;
  completed_at: string | null;
  created_at: string;
}

export interface DriverPickupStop {
  sub_order_id: string;
  order_id: string;
  shop_id: string;
  shop_name: string;
  shop_address: string;
  sub_order_status: SubOrderStatus;
  manifest_version: number;
  handoff_mismatch_flagged: boolean;
  arrived_at: string | null;
}

export interface DriverManifestItem {
  order_item_id: string;
  order_id: string;
  sub_order_id: string;
  shop_id: string;
  item_name: string;
  accepted_qty: number | null;
  packed_qty: number | null;
  handed_over_qty: number | null;
  delivered_qty: number | null;
}

export interface OrderCustomerContact {
  order_id: string;
  customer_first_name: string;
  delivery_address: string;
  customer_phone: string;
}

export interface OrderDispute {
  id: string;
  order_id: string;
  status: 'submitted' | 'under_review' | 'approved' | 'rejected';
  is_full_order_claim: boolean;
  customer_note: string;
  reviewer_note: string | null;
  refund_amount_paise: number;
  includes_delivery_fee: boolean;
  created_at: string;
  resolved_at: string | null;
}
