-- =============================================================================
-- Migration 0006: Security Advisor Fixes (Function Privileges & search_path)
-- =============================================================================

-- 1) Fix mutable search_path on private helper functions (Lint 0011)
alter function private.generate_pin4() set search_path = '';
alter function private.raise_http_error(integer, text, text, jsonb) set search_path = '';

-- 2) Revoke default PUBLIC / anon / authenticated EXECUTE on service-role-only functions (Lints 0028 & 0029)
revoke all on function public.activate_order_on_capture(text, text, integer, text, text) from public, anon, authenticated;
grant execute on function public.activate_order_on_capture(text, text, integer, text, text) to service_role;

revoke all on function public.attach_razorpay_order(uuid, text) from public, anon, authenticated;
grant execute on function public.attach_razorpay_order(uuid, text) to service_role;

revoke all on function public.claim_due_refund_jobs(integer) from public, anon, authenticated;
grant execute on function public.claim_due_refund_jobs(integer) to service_role;

revoke all on function public.create_checkout_order(uuid, jsonb, uuid) from public, anon, authenticated;
grant execute on function public.create_checkout_order(uuid, jsonb, uuid) to service_role;

revoke all on function public.fail_pending_payment_order(uuid, text, text) from public, anon, authenticated;
grant execute on function public.fail_pending_payment_order(uuid, text, text) to service_role;

revoke all on function public.process_due_timeouts() from public, anon, authenticated;
grant execute on function public.process_due_timeouts() to service_role;

revoke all on function public.record_refund_manual_escalation(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.record_refund_manual_escalation(uuid, uuid, text) to service_role;

revoke all on function public.resolve_order_dispute(uuid, text, text, boolean, uuid) from public, anon, authenticated;
grant execute on function public.resolve_order_dispute(uuid, text, text, boolean, uuid) to service_role;

revoke all on function public.verify_order_ledger_invariant(uuid) from public, anon, authenticated;
grant execute on function public.verify_order_ledger_invariant(uuid) to service_role;

-- 3) Revoke default PUBLIC / anon EXECUTE on authenticated-user RPCs (Lint 0028)
revoke all on function public.customer_cancel_order(uuid, uuid) from public, anon;
grant execute on function public.customer_cancel_order(uuid, uuid) to authenticated, service_role;

revoke all on function public.driver_abort_handoff_dispute(uuid, text, uuid) from public, anon;
grant execute on function public.driver_abort_handoff_dispute(uuid, text, uuid) to authenticated, service_role;

revoke all on function public.driver_arrive_at_customer(uuid, uuid) from public, anon;
grant execute on function public.driver_arrive_at_customer(uuid, uuid) to authenticated, service_role;

revoke all on function public.driver_arrive_at_shop(uuid, uuid) from public, anon;
grant execute on function public.driver_arrive_at_shop(uuid, uuid) to authenticated, service_role;

revoke all on function public.driver_claim_job(uuid, uuid) from public, anon;
grant execute on function public.driver_claim_job(uuid, uuid) to authenticated, service_role;

revoke all on function public.driver_complete_delivery(uuid, text, jsonb, uuid) from public, anon;
grant execute on function public.driver_complete_delivery(uuid, text, jsonb, uuid) to authenticated, service_role;

revoke all on function public.driver_confirm_pickup_pin(uuid, text, integer, uuid) from public, anon;
grant execute on function public.driver_confirm_pickup_pin(uuid, text, integer, uuid) to authenticated, service_role;

revoke all on function public.driver_fail_delivery_at_door(uuid, text, uuid) from public, anon;
grant execute on function public.driver_fail_delivery_at_door(uuid, text, uuid) to authenticated, service_role;

revoke all on function public.driver_flag_handoff_mismatch(uuid, text, uuid) from public, anon;
grant execute on function public.driver_flag_handoff_mismatch(uuid, text, uuid) to authenticated, service_role;

revoke all on function public.driver_report_mid_route_emergency(uuid, text, uuid) from public, anon;
grant execute on function public.driver_report_mid_route_emergency(uuid, text, uuid) to authenticated, service_role;

revoke all on function public.driver_report_shop_unavailable(uuid, uuid) from public, anon;
grant execute on function public.driver_report_shop_unavailable(uuid, uuid) to authenticated, service_role;

revoke all on function public.driver_toggle_online(boolean) from public, anon;
grant execute on function public.driver_toggle_online(boolean) to authenticated, service_role;

revoke all on function public.driver_unassign_pre_pickup(uuid, text, uuid) from public, anon;
grant execute on function public.driver_unassign_pre_pickup(uuid, text, uuid) to authenticated, service_role;

revoke all on function public.shop_mark_ready_or_update_packed(uuid, jsonb, boolean, uuid) from public, anon;
grant execute on function public.shop_mark_ready_or_update_packed(uuid, jsonb, boolean, uuid) to authenticated, service_role;

revoke all on function public.shop_respond_sub_order(uuid, text, jsonb, text, uuid) from public, anon;
grant execute on function public.shop_respond_sub_order(uuid, text, jsonb, text, uuid) to authenticated, service_role;

revoke all on function public.shop_toggle_open(boolean) from public, anon;
grant execute on function public.shop_toggle_open(boolean) to authenticated, service_role;

revoke all on function public.shop_update_item_stock(uuid, integer) from public, anon;
grant execute on function public.shop_update_item_stock(uuid, integer) to authenticated, service_role;

revoke all on function public.submit_order_dispute(uuid, jsonb, text, text[], uuid) from public, anon;
grant execute on function public.submit_order_dispute(uuid, jsonb, text, text[], uuid) to authenticated, service_role;

revoke all on function public.upsert_cart_item(uuid, integer) from public, anon;
grant execute on function public.upsert_cart_item(uuid, integer) to authenticated, service_role;
