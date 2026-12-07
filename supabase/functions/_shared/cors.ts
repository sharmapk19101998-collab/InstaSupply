export const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-cron-secret',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};

export function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, 'Content-Type': 'application/json' },
  });
}

export function extractPgRestHttpError(error: { message?: string; details?: string; code?: string } | null) {
  if (!error) return { status: 500, body: { code: 'UNKNOWN_ERROR', message: 'Unknown error' } };
  let status = 400;
  try {
    if (error.details) {
      const d = JSON.parse(error.details);
      if (typeof d?.status === 'number') status = d.status;
    }
  } catch {
    // ignore non-JSON details
  }
  try {
    const parsed = JSON.parse(error.message ?? '{}');
    if (parsed && typeof parsed === 'object' && parsed.code) {
      return { status, body: parsed };
    }
  } catch {
    // ignore non-JSON message
  }
  return {
    status,
    body: { code: error.code ?? 'RPC_ERROR', message: error.message ?? 'Database error' },
  };
}
