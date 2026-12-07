export class RazorpayApiError extends Error {
  status: number;
  retryable: boolean;
  payload: unknown;

  constructor(status: number, message: string, payload: unknown) {
    super(message);
    this.status = status;
    this.retryable = status === 429 || status >= 500;
    this.payload = payload;
  }
}

function getRazorpayAuthHeader(): { keyId: string; authHeader: string } {
  const keyId = Deno.env.get('RAZORPAY_KEY_ID');
  const keySecret = Deno.env.get('RAZORPAY_KEY_SECRET');
  if (!keyId || !keySecret) {
    throw new Error('Razorpay credentials (RAZORPAY_KEY_ID / RAZORPAY_KEY_SECRET) are not configured');
  }
  return {
    keyId,
    authHeader: `Basic ${btoa(`${keyId}:${keySecret}`)}`,
  };
}

async function razorpayFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const { authHeader } = getRazorpayAuthHeader();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const res = await fetch(`https://api.razorpay.com/v1${path}`, {
      ...init,
      signal: controller.signal,
      headers: {
        Authorization: authHeader,
        'Content-Type': 'application/json',
        ...(init?.headers ?? {}),
      },
    });
    const text = await res.text();
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      json = { raw: text };
    }
    if (!res.ok) {
      throw new RazorpayApiError(
        res.status,
        (json as { error?: { description?: string } })?.error?.description ?? `Razorpay HTTP ${res.status}`,
        json,
      );
    }
    return json as T;
  } finally {
    clearTimeout(timeout);
  }
}

export interface RazorpayOrder {
  id: string;
  amount: number;
  currency: string;
  receipt: string;
  status: string;
}

export interface RazorpayPayment {
  id: string;
  order_id: string;
  amount: number;
  currency: string;
  status: string;
  error_description?: string | null;
}

export interface RazorpayRefund {
  id: string;
  payment_id: string;
  amount: number;
  status: string;
  receipt?: string | null;
  notes?: Record<string, string>;
}

export async function createRazorpayOrder(amountPaise: number, orderId: string): Promise<RazorpayOrder> {
  return razorpayFetch<RazorpayOrder>('/orders', {
    method: 'POST',
    body: JSON.stringify({
      amount: amountPaise,
      currency: 'INR',
      receipt: `ord_${orderId.replaceAll('-', '').slice(0, 32)}`,
      payment_capture: 1,
      notes: { app_order_id: orderId },
    }),
  });
}

export async function fetchRazorpayPayment(paymentId: string): Promise<RazorpayPayment> {
  return razorpayFetch<RazorpayPayment>(`/payments/${encodeURIComponent(paymentId)}`, {
    method: 'GET',
  });
}

export async function fetchRazorpayOrderPayments(
  razorpayOrderId: string,
): Promise<{ items: RazorpayPayment[] }> {
  return razorpayFetch<{ items: RazorpayPayment[] }>(
    `/orders/${encodeURIComponent(razorpayOrderId)}/payments`,
    { method: 'GET' },
  );
}

export async function fetchRazorpayPaymentRefunds(
  paymentId: string,
): Promise<{ items: RazorpayRefund[] }> {
  return razorpayFetch<{ items: RazorpayRefund[] }>(
    `/payments/${encodeURIComponent(paymentId)}/refunds`,
    { method: 'GET' },
  );
}

export async function createRazorpayRefund(
  paymentId: string,
  amountPaise: number,
  idempotencyKey: string,
): Promise<RazorpayRefund> {
  const receipt = idempotencyKey.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 40);
  return razorpayFetch<RazorpayRefund>(`/payments/${encodeURIComponent(paymentId)}/refund`, {
    method: 'POST',
    body: JSON.stringify({
      amount: amountPaise,
      speed: 'normal',
      receipt,
      notes: { idempotency_key: idempotencyKey },
    }),
  });
}

export async function verifyHmacSha256Hex(
  secret: string,
  message: string,
  expectedHexSignature: string,
): Promise<boolean> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sigBuf = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  const actualHex = Array.from(new Uint8Array(sigBuf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');

  if (actualHex.length !== expectedHexSignature.length) return false;
  let diff = 0;
  for (let i = 0; i < actualHex.length; i++) {
    diff |= actualHex.charCodeAt(i) ^ expectedHexSignature.charCodeAt(i);
  }
  return diff === 0;
}
