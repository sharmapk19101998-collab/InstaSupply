import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { jsonResponse } from '../_shared/cors.ts';
import { createRazorpayRefund, verifyHmacSha256Hex } from '../_shared/razorpay.ts';
import { getSupabaseAdmin } from '../_shared/supabaseAdmin.ts';

Deno.serve(async (req: Request) => {
  if (req.method !== 'POST') {
    return jsonResponse({ code: 'METHOD_NOT_ALLOWED', message: 'POST required' }, 405);
  }

  try {
    const webhookSecret = Deno.env.get('RAZORPAY_WEBHOOK_SECRET');
    if (!webhookSecret) {
      return jsonResponse({ code: 'CONFIG_ERROR', message: 'RAZORPAY_WEBHOOK_SECRET missing' }, 500);
    }

    const signature = req.headers.get('x-razorpay-signature');
    const rawBody = await req.text();
    if (!signature) {
      return jsonResponse({ code: 'MISSING_SIGNATURE', message: 'Missing webhook signature' }, 401);
    }

    const isValid = await verifyHmacSha256Hex(webhookSecret, rawBody, signature);
    if (!isValid) {
      return jsonResponse({ code: 'INVALID_SIGNATURE', message: 'Invalid webhook signature' }, 401);
    }

    const payload = JSON.parse(rawBody);
    const eventName = payload?.event as string | undefined;
    const eventId = req.headers.get('x-razorpay-event-id') ??
      `${eventName ?? 'evt'}:${payload?.created_at ?? Date.now()}`;

    const admin = getSupabaseAdmin();

    if (eventName === 'payment.captured') {
      const entity = payload?.payload?.payment?.entity;
      if (!entity?.id || !entity?.order_id) {
        return jsonResponse({ ok: true, ignored: 'missing payment fields' });
      }

      const { data: actRes, error: actErr } = await admin.rpc('activate_order_on_capture', {
        p_razorpay_order_id: entity.order_id,
        p_razorpay_payment_id: entity.id,
        p_amount_paise: entity.amount,
        p_currency: entity.currency,
        p_event_id: eventId,
      });

      if (actErr) {
        return jsonResponse({ code: 'ACTIVATION_ERROR', message: actErr.message }, 500);
      }

      const result = actRes as {
        late_capture_refund?: boolean;
        amount_mismatch_refund?: boolean;
      };
      if (result?.late_capture_refund || result?.amount_mismatch_refund) {
        await createRazorpayRefund(
          entity.id,
          entity.amount,
          `webhook_auto_refund:${entity.id}`,
        );
      }
      return jsonResponse({ ok: true, handled: eventName, result });
    }

    if (eventName === 'payment.failed') {
      const entity = payload?.payload?.payment?.entity;
      if (entity?.order_id) {
        const { data: order } = await admin
          .from('orders')
          .select('id')
          .eq('razorpay_order_id', entity.order_id)
          .maybeSingle();

        if (order?.id) {
          await admin.rpc('fail_pending_payment_order', {
            p_order_id: order.id,
            p_reason: entity.error_description ?? entity.error_reason ?? 'payment_declined',
            p_razorpay_payment_id: entity.id,
          });
        }
      }
      return jsonResponse({ ok: true, handled: 'payment.failed' });
    }

    if (eventName === 'refund.processed') {
      const refundEntity = payload?.payload?.refund?.entity;
      if (refundEntity?.id) {
        const idempotencyKey = refundEntity?.notes?.idempotency_key as string | undefined;
        let query = admin
          .from('refund_outbox')
          .select('id, refund_entry_id')
          .eq('razorpay_refund_id', refundEntity.id);

        if (idempotencyKey) {
          query = admin
            .from('refund_outbox')
            .select('id, refund_entry_id')
            .eq('idempotency_key', idempotencyKey);
        }

        const { data: job } = await query.maybeSingle();
        if (job) {
          await admin
            .from('refund_outbox')
            .update({
              status: 'succeeded',
              razorpay_refund_id: refundEntity.id,
              updated_at: new Date().toISOString(),
            })
            .eq('id', job.id);

          await admin
            .from('customer_refund_entries')
            .update({
              provider_status: 'processed',
              razorpay_refund_id: refundEntity.id,
              processed_at: new Date().toISOString(),
            })
            .eq('id', job.refund_entry_id);
        }
      }
      return jsonResponse({ ok: true, handled: 'refund.processed' });
    }

    if (eventName === 'refund.failed') {
      const refundEntity = payload?.payload?.refund?.entity;
      const idempotencyKey = refundEntity?.notes?.idempotency_key as string | undefined;
      if (idempotencyKey || refundEntity?.id) {
        const filterCol = idempotencyKey ? 'idempotency_key' : 'razorpay_refund_id';
        const filterVal = idempotencyKey ?? refundEntity.id;
        const { data: job } = await admin
          .from('refund_outbox')
          .select('id, refund_entry_id')
          .eq(filterCol, filterVal)
          .maybeSingle();

        if (job) {
          await admin
            .from('refund_outbox')
            .update({
              status: 'needs_manual_action',
              last_error: 'Razorpay refund.failed webhook received',
              updated_at: new Date().toISOString(),
            })
            .eq('id', job.id);

          await admin
            .from('customer_refund_entries')
            .update({ provider_status: 'failed_manual' })
            .eq('id', job.refund_entry_id);
        }
      }
      return jsonResponse({ ok: true, handled: 'refund.failed' });
    }

    return jsonResponse({ ok: true, ignored: eventName ?? 'unknown' });
  } catch (err) {
    return jsonResponse(
      { code: 'WEBHOOK_ERROR', message: err instanceof Error ? err.message : 'Unexpected error' },
      500,
    );
  }
});
