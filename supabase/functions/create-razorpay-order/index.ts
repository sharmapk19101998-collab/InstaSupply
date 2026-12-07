import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { corsHeaders, extractPgRestHttpError, jsonResponse } from '../_shared/cors.ts';
import { createRazorpayOrder } from '../_shared/razorpay.ts';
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
    const items = body?.items;
    const requestId = body?.request_id ?? crypto.randomUUID();
    const keyId = Deno.env.get('RAZORPAY_KEY_ID');
    if (!keyId) {
      return jsonResponse({ code: 'CONFIG_ERROR', message: 'RAZORPAY_KEY_ID is not configured' }, 500);
    }

    const admin = getSupabaseAdmin();
    const { data, error } = await admin.rpc('create_checkout_order', {
      p_customer_id: user.id,
      p_items: items,
      p_request_id: requestId,
    });

    if (error) {
      const mapped = extractPgRestHttpError(error);
      return jsonResponse(mapped.body, mapped.status);
    }

    const checkoutRes = data as {
      ok: boolean;
      order_id: string;
      initial_items_paise: number;
      delivery_fee_paise: number;
      initial_total_paise: number;
    };

    // If idempotent retry already attached a Razorpay order, reuse it
    const { data: existingOrder } = await admin
      .from('orders')
      .select('razorpay_order_id')
      .eq('id', checkoutRes.order_id)
      .single();

    if (existingOrder?.razorpay_order_id) {
      return jsonResponse({
        ok: true,
        order_id: checkoutRes.order_id,
        razorpay_order_id: existingOrder.razorpay_order_id,
        amount_paise: checkoutRes.initial_total_paise,
        currency: 'INR',
        key_id: keyId,
      });
    }

    try {
      const rzpOrder = await createRazorpayOrder(checkoutRes.initial_total_paise, checkoutRes.order_id);
      const { error: attachErr } = await admin.rpc('attach_razorpay_order', {
        p_order_id: checkoutRes.order_id,
        p_razorpay_order_id: rzpOrder.id,
      });
      if (attachErr) throw attachErr;

      return jsonResponse({
        ok: true,
        order_id: checkoutRes.order_id,
        razorpay_order_id: rzpOrder.id,
        amount_paise: checkoutRes.initial_total_paise,
        currency: 'INR',
        key_id: keyId,
      });
    } catch (rzpErr) {
      // Release reserved stock if Razorpay order creation failed
      await admin.rpc('fail_pending_payment_order', {
        p_order_id: checkoutRes.order_id,
        p_reason: 'razorpay_order_create_failed',
      });
      return jsonResponse(
        {
          code: 'PAYMENT_INIT_FAILED',
          message: rzpErr instanceof Error ? rzpErr.message : 'Failed to initialize Razorpay order',
        },
        502,
      );
    }
  } catch (err) {
    return jsonResponse(
      { code: 'INTERNAL_ERROR', message: err instanceof Error ? err.message : 'Unexpected error' },
      500,
    );
  }
});
