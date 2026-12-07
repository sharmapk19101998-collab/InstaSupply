import 'react-native-url-polyfill/auto';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { createClient } from '@supabase/supabase-js';
import * as Crypto from 'expo-crypto';
import { ENV } from './config';

const fallbackUrl = 'https://placeholder.supabase.co';
const fallbackKey = 'placeholder-anon-key';

export const supabase = createClient(
  ENV.supabaseUrl || fallbackUrl,
  ENV.supabaseAnonKey || fallbackKey,
  {
    auth: {
      storage: AsyncStorage,
      autoRefreshToken: true,
      persistSession: true,
      detectSessionInUrl: false,
    },
  },
);

export function newRequestId(): string {
  return Crypto.randomUUID();
}

export async function triggerOutboxAndTimeouts(): Promise<void> {
  try {
    await supabase.functions.invoke('process-refund-outbox', { body: {} });
  } catch {
    // Non-blocking best-effort trigger; pg_cron also sweeps periodically
  }
}
