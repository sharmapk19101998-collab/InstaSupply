import { Session } from '@supabase/supabase-js';
import { StatusBar } from 'expo-status-bar';
import React, { useEffect, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';
import { supabase } from './src/lib/supabase';
import { LoginScreen } from './src/screens/LoginScreen';
import { CustomerShell } from './src/screens/customer/CustomerShell';
import { DriverShell } from './src/screens/driver/DriverShell';
import { ShopShell } from './src/screens/shop/ShopShell';
import { Profile } from './src/types/domain';

export default function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    supabase.auth.getSession().then(({ data }) => {
      setSession(data.session ?? null);
      if (!data.session) setLoading(false);
    });

    const { data: sub } = supabase.auth.onAuthStateChange((_event, nextSession) => {
      setSession(nextSession ?? null);
      if (!nextSession) {
        setProfile(null);
        setLoading(false);
      }
    });

    return () => sub.subscription.unsubscribe();
  }, []);

  useEffect(() => {
    if (!session?.user?.id) return;
    setLoading(true);
    supabase
      .from('profiles')
      .select('*')
      .eq('id', session.user.id)
      .single()
      .then(({ data }) => {
        setProfile((data as Profile) ?? null);
        setLoading(false);
      });
  }, [session?.user?.id]);

  return (
    <SafeAreaProvider>
      <AppContent
        session={session}
        profile={profile}
        loading={loading}
      />
    </SafeAreaProvider>
  );
}

function AppContent({
  session,
  profile,
  loading,
}: {
  session: Session | null;
  profile: Profile | null;
  loading: boolean;
}) {
  if (loading || !session || !profile) {
    return (
      <SafeAreaView style={styles.safe} edges={['top', 'bottom']}>
        <StatusBar style="dark" />
        {loading ? (
          <View style={styles.center}>
            <ActivityIndicator size="large" color="#0F766E" />
          </View>
        ) : !session ? (
          <LoginScreen />
        ) : (
          <View style={styles.center}>
            <Text style={styles.err}>Profile not found for this account.</Text>
            <TouchableOpacity style={styles.btn} onPress={() => supabase.auth.signOut()}>
              <Text style={styles.btnText}>Sign Out</Text>
            </TouchableOpacity>
          </View>
        )}
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.safe} edges={['bottom']}>
      {profile.role === 'customer' ? (
        <CustomerShell profile={profile} userEmail={session.user.email ?? ''} />
      ) : profile.role === 'shop' ? (
        <ShopShell profile={profile} />
      ) : (
        <DriverShell profile={profile} />
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: '#F8FAFC' },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12 },
  err: { fontSize: 14, color: '#991B1B', fontWeight: '600' },
  btn: { backgroundColor: '#0F766E', paddingHorizontal: 16, paddingVertical: 10, borderRadius: 8 },
  btnText: { color: '#FFFFFF', fontWeight: '700' },
});
