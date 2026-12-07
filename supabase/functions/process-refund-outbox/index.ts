import 'jsr:@supabase/functions-js/edge-runtime.d.ts';
import { corsHeaders, jsonResponse } from '../_shared/cors.ts';
import {
  createRazorpayRefund,
  fetchRazorpayOrderPayments,
  fetchRazorpayPaymentRefunds,
  RazorpayApiError,
} from '../_shared/razorpay.ts';
import { getAuthenticatedUser, getSupabaseAdmin } from '../_shared/supabaseAdmin.ts';

const BACKOFF_MINUTES = [1, 5, 15, 30, 60];

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') {
    return new Response('ok', { headers: corsHeaders });
  }
  if (req.method !== 'POST') {
    return jsonResponse({ code: 'METHOD_NOT_ALLOWED', message: 'POST required' }, 405);
  }

  try {
    // Allow either an authenticated app user triggering immediate flush or internal cron secret / service_role
    const cronSecret = Deno.env.get('INTERNAL_CRON_SECRET');
    const reqCronSecret = req.headers.get('x-cron-secret');
    const authHeader = req.headers.get('Authorization') ?? '';
    const serviceRole = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');

    const isCron = Boolean(cronSecret && reqCronSecret === cronSecret);
    const isService = Boolean(serviceRole && authHeader === `Bearer ${serviceRole}`);
    const user = !isCron && !isService ? await getAuthenticatedUser(req) : null;

    if (!isCron && !isService && !user) {
      return jsonResponse({ code: 'UNAUTHORIZED', message: 'Authorization required' }, 401);
    }

    const admin = getSupabaseAdmin();

    // 1. Run pure-SQL due timeouts (5m shop SLA, 30m dispatch, 15m/25m pre-pickup, 45m mid-route)
    const { data: timeoutRes } = await admin.rpc('process_due_timeouts');

    // 2. Check expired pending_payment orders against Razorpay API before expiring (Decision 27 #2)
    const { data: expiredPending } = await admin
      .from('orders')
      .select('id, razorpay_order_id')
      .eq('status', 'pending_payment')
      .lte('payment_expires_at', new Date().toISOString())
      .limit(20);

    let expiredCount = 0;
    let recoveredCount = 0;

    for (const pending of expiredPending ?? []) {
      let capturedFound = false;
      if (pending.razorpay_order_id && Deno.env.get('RAZORPAY_KEY_SECRET')) {
        try {
          const paymentsRes = await fetchRazorpayOrderPayments(pending.razorpay_order_id);
          const captured = paymentsRes.items?.find((p) => p.status === 'captured');
          if (captured) {
            await admin.rpc('activate_order_on_capture', {
              p_razorpay_order_id: pending.razorpay_order_id,
              p_razorpay_payment_id: captured.id,
              p_amount_paise: captured.amount,
              p_currency: captured.currency,
              p_event_id: null,
            });
            capturedFound = true;
            recoveredCount++;
          }
        } catch (err) {
          console.error('Razorpay check before expiry failed:', err);
          continue; // Do not expire blindly if Razorpay API check failed
        }
      }

      if (!capturedFound) {
        await admin.rpc('fail_pending_payment_order', {
          p_order_id: pending.id,
          p_reason: 'payment_timeout',
        });
        expiredCount++;
      }
    }

    // 3. Atomically claim due refund_outbox jobs via FOR UPDATE SKIP LOCKED
    const { data: outboxJobs } = await admin.rpc('claim_due_refund_jobs', { p_limit: 25 });

    let succeededCount = 0;
    let retryCount = 0;
    let manualCount = 0;

    for (const job of (outboxJobs as Array<{
      id: string;
      refund_entry_id: string;
      order_id: string;
      razorpay_payment_id: string;
      amount_paise: number;
      idempotency_key: string;
      attempts: number;
      max_attempts: number;
    }> | null) ?? []) {
      try {
        // Dedup check against Razorpay before retrying
        const existingRefunds = await fetchRazorpayPaymentRefunds(job.razorpay_payment_id);
        const match = existingRefunds.items?.find(
          (r) => r.notes?.idempotency_key === job.idempotency_key,
        );

        const refund = match ??
          (await createRazorpayRefund(
            job.razorpay_payment_id,
            job.amount_paise,
            job.idempotency_key,
          ));

        const nowIso = new Date().toISOString();
        await admin
          .from('refund_outbox')
          .update({
            status: 'succeeded',
            razorpay_refund_id: refund.id,
            attempts: job.attempts + 1,
            updated_at: nowIso,
          })
          .eq('id', job.id);

        await admin
          .from('customer_refund_entries')
          .update({
            provider_status: 'processed',
            razorpay_refund_id: refund.id,
            processed_at: nowIso,
          })
          .eq('id', job.refund_entry_id);

        succeededCount++;
      } catch (err) {
        const nextAttempt = job.attempts + 1;
        const message = err instanceof Error ? err.message : 'Unknown refund error';
        const isRetryable = err instanceof RazorpayApiError ? err.retryable : true;

        if (!isRetryable || nextAttempt >= job.max_attempts) {
          await admin
            .from('refund_outbox')
            .update({
              status: 'needs_manual_action',
              attempts: nextAttempt,
              last_error: message,
              updated_at: new Date().toISOString(),
            })
            .eq('id', job.id);

          await admin
            .from('customer_refund_entries')
            .update({ provider_status: 'failed_manual' })
            .eq('id', job.refund_entry_id);

          await admin.rpc('record_refund_manual_escalation', {
            p_order_id: job.order_id,
            p_outbox_id: job.id,
            p_error: message,
          });

          manualCount++;
        } else {
          const delayMins = BACKOFF_MINUTES[Math.min(nextAttempt - 1, BACKOFF_MINUTES.length - 1)];
          const nextRetry = new Date(Date.now() + delayMins * 60_000).toISOString();
          await admin
            .from('refund_outbox')
            .update({
              status: 'retry_scheduled',
              attempts: nextAttempt,
              next_retry_at: nextRetry,
              last_error: message,
              updated_at: new Date().toISOString(),
            })
            .eq('id', job.id);

          retryCount++;
        }
      }
    }

    return jsonResponse({
      ok: true,
      timeouts: timeoutRes,
      pending_payments_expired: expiredCount,
      pending_payments_recovered: recoveredCount,
      refunds_succeeded: succeededCount,
      refunds_retry_scheduled: retryCount,
      refunds_needs_manual_action: manualCount,
    });
  } catch (err) {
    return jsonResponse(
      { code: 'OUTBOX_ERROR', message: err instanceof Error ? err.message : 'Unexpected error' },
      500,
    );
  }
});
