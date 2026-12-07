export const DELIVERY_FEE_PAISE = 5000;

export const ENV = {
  supabaseUrl: process.env.EXPO_PUBLIC_SUPABASE_URL ?? '',
  supabaseAnonKey: process.env.EXPO_PUBLIC_SUPABASE_ANON_KEY ?? '',
  razorpayKeyId: process.env.EXPO_PUBLIC_RAZORPAY_KEY_ID ?? '',
};

export function isSupabaseConfigured(): boolean {
  return (
    ENV.supabaseUrl.startsWith('https://') &&
    !ENV.supabaseUrl.includes('YOUR_PROJECT_REF') &&
    ENV.supabaseAnonKey.length > 20 &&
    !ENV.supabaseAnonKey.includes('YOUR_SUPABASE')
  );
}
