export interface AppErrorInfo {
  code: string;
  message: string;
  conflicts?: Array<{
    catalog_item_id: string;
    item_name?: string;
    shop_name?: string;
    reason: string;
    seen_unit_price?: number;
    current_unit_price?: number;
    requested_qty?: number;
    available_stock?: number;
  }>;
}

export function parseRpcError(err: unknown): AppErrorInfo {
  if (!err || typeof err !== 'object') {
    return { code: 'UNKNOWN', message: String(err ?? 'Something went wrong') };
  }
  const rawMsg = (err as { message?: string }).message ?? 'Request failed';
  try {
    const parsed = JSON.parse(rawMsg);
    if (parsed && typeof parsed === 'object' && parsed.message) {
      return {
        code: String(parsed.code ?? 'RPC_ERROR'),
        message: String(parsed.message),
        conflicts: Array.isArray(parsed.conflicts) ? parsed.conflicts : undefined,
      };
    }
  } catch {
    // non-JSON Postgres error
  }
  return {
    code: String((err as { code?: string }).code ?? 'ERROR'),
    message: rawMsg,
  };
}
