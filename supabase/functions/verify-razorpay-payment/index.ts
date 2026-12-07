import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { corsHeaders, jsonResponse } from '../_shared/cors.ts';
import {
  createRazorpayRefund,
  fetchRazorpayPayment,
  verifyHmacSha256Hex,
} from '../_shared/razorpay.ts';
import { getAuthenticatedUser, getSupabaseAdmin } from '../_shared/supabaseAdmin.ts';

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }
  if (req.method !== 'POST') {
    return jsonResponse({ code: 'METHOD_NOT_ALLOWED', message: 'POST required' }, 405);
  }

  try {
    const user = await getAuthenticatedUser(req);
    if (!user) {
      return jsonResponse({ code: 'UNAUTHORIZED', message: 'Authentication required' }, 401);
    }

    const body = await req.json();
    const orderId = body?.order_id as string | undefined;
    if (!orderId) {
      return jsonResponse({ code: 'BAD_REQUEST', message: 'order_id is required' }, 400);
    }

    const admin = getSupabaseAdmin();
    const { data: order, error: orderErr } = await admin
      .from('orders')
      .select('id, customer_id, status, razorpay_order_id, initial_total_paise')
      .eq('id', orderId)
      .single();

    if (orderErr || !order || order.customer_id !== user.id) {
      return jsonResponse({ code: 'NOT_FOUND', message: 'Order not found' }, 404);
    }

    // Handle explicit WebView payment failure / user cancellation callback
    if (body?.action === 'payment_failed') {
      const reason = typeof body?.reason === 'string' && body.reason.trim()
        ? body.reason.trim()
        : 'payment_declined';
      const { data: failRes } = await admin.rpc('fail_pending_payment_order', {
        p_order_id: order.id,
        p_reason: reason,
        p_razorpay_payment_id: body?.razorpay_payment_id ?? null,
      });
      return jsonResponse(failRes ?? { ok: true, status: 'payment_failed' });
    }

    const razorpayOrderId = body?.razorpay_order_id as string | undefined;
    const razorpayPaymentId = body?.razorpay_payment_id as string | undefined;
    const razorpaySignature = body?.razorpay_signature as string | undefined;

    if (!razorpayOrderId || !razorpayPaymentId || !razorpaySignature) {
      return jsonResponse({ code: 'BAD_REQUEST', message: 'Missing Razorpay verification fields' }, 400);
    }
    if (order.razorpay_order_id !== razorpayOrderId) {
      return jsonResponse({ code: 'ORDER_MISMATCH', message: 'Razorpay order ID mismatch' }, 409);
    }

    const keySecret = Deno.env.get('RAZORPAY_KEY_SECRET');
    if (!keySecret) {
      return jsonResponse({ code: 'CONFIG_ERROR', message: 'RAZORPAY_KEY_SECRET missing' }, 500);
    }

    const sigValid = await verifyHmacSha256Hex(
      keySecret,
      `${razorpayOrderId}|${razorpayPaymentId}`,
      razorpaySignature,
    );
    if (!sigValid) {
      return jsonResponse({ code: 'INVALID_SIGNATURE', message: 'Razorpay signature verification failed' }, 401);
    }

    // Always verify authoritative payment status directly with Razorpay API
    const payment = await fetchRazorpayPayment(razorpayPaymentId);
    if (payment.order_id !== razorpayOrderId) {
      return jsonResponse({ code: 'PAYMENT_MISMATCH', message: 'Payment belongs to a different Razorpay order' }, 409);
    }

    if (payment.status === 'failed') {
      const { data: failRes } = await admin.rpc('fail_pending_payment_order', {
        p_order_id: order.id,
        p_reason: payment.error_description ?? 'payment_declined',
        p_razorpay_payment_id: payment.id,
      });
      return jsonResponse({ ok: false, ...(failRes as Record<string, unknown>) }, 409);
    }

    if (payment.status !== 'captured') {
      return jsonResponse(
        { ok: false, status: payment.status, message: 'Payment is not captured yet' },
        202,
      );
    }

    const { data: actRes, error: actErr } = await admin.rpc('activate_order_on_capture', {
      p_razorpay_order_id: razorpayOrderId,
      p_razorpay_payment_id: payment.id,
      p_amount_paise: payment.amount,
      p_currency: payment.currency,
      p_event_id: null,
    });

    if (actErr) {
      return jsonResponse({ code: 'ACTIVATION_ERROR', message: actErr.message }, 500);
    }

    const result = actRes as {
      ok: boolean;
      late_capture_refund?: boolean;
      amount_mismatch_refund?: boolean;
      amount_paise?: number;
    };

    if (result.late_capture_refund || result.amount_mismatch_refund) {
      try {
        await createRazorpayRefund(
          payment.id,
          payment.amount,
          `auto_refund:${order.id}:${payment.id}`,
        );
      } catch (refundErr) {
        console.error('Automatic late/mismatch refund failed:', refundErr);
      }
      return jsonResponse({ ok: false, refunded: true, ...result }, 409);
    }

    return jsonResponse(result);
  } catch (err) {
    return jsonResponse(
      { code: 'INTERNAL_ERROR', message: err instanceof Error ? err.message : 'Unexpected error' },
      500,
    );
  }
});
