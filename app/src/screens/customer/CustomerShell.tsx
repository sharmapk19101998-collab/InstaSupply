import { StatusBar } from 'expo-status-bar';
import React, { useEffect, useState } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { supabase } from '../../lib/supabase';
import { CustomerProfile, Profile } from '../../types/domain';
import { CatalogScreen } from './CatalogScreen';
import { CustomerOrdersScreen } from './CustomerOrdersScreen';

interface Props {
  profile: Profile;
  userEmail: string;
}

export function CustomerShell({ profile, userEmail }: Props) {
  const insets = useSafeAreaInsets();
  const [tab, setTab] = useState<'browse' | 'orders'>('browse');
  const [selectedOrderId, setSelectedOrderId] = useState<string | null>(null);
  const [customerProfile, setCustomerProfile] = useState<CustomerProfile | null>(null);

  useEffect(() => {
    supabase
      .from('customer_profiles')
      .select('*')
      .eq('user_id', profile.id)
      .single()
      .then(({ data }) => {
        if (data) setCustomerProfile(data as CustomerProfile);
      });
  }, [profile.id]);

  return (
    <View style={styles.root}>
      <StatusBar style="light" />
      <View style={[styles.header, { paddingTop: insets.top + 12 }]}>
        <View>
          <Text style={styles.headerTitle}>{profile.full_name} (Customer)</Text>
          <Text style={styles.headerSub}>
            {customerProfile?.neighborhood ?? 'Indiranagar'}
            {customerProfile && customerProfile.abuse_strikes > 0
              ? ` · Strikes: ${customerProfile.abuse_strikes}`
              : ''}
          </Text>
        </View>
        <TouchableOpacity onPress={() => supabase.auth.signOut()} style={styles.logoutBtn}>
          <Text style={styles.logoutText}>Sign Out</Text>
        </TouchableOpacity>
      </View>

      <View style={styles.tabs}>
        <TouchableOpacity
          style={[styles.tab, tab === 'browse' && styles.tabActive]}
          onPress={() => setTab('browse')}
        >
          <Text style={[styles.tabText, tab === 'browse' && styles.tabTextActive]}>
            Browse & Cart
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.tab, tab === 'orders' && styles.tabActive]}
          onPress={() => setTab('orders')}
        >
          <Text style={[styles.tabText, tab === 'orders' && styles.tabTextActive]}>
            My Orders
          </Text>
        </TouchableOpacity>
      </View>

      {tab === 'browse' ? (
        <CatalogScreen
          profile={profile}
          customerProfile={customerProfile}
          userEmail={userEmail}
          onOrderCreated={(orderId) => {
            setSelectedOrderId(orderId);
            setTab('orders');
          }}
        />
      ) : (
        <CustomerOrdersScreen
          customerId={profile.id}
          selectedOrderId={selectedOrderId}
          onSelectOrder={setSelectedOrderId}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#F8FAFC' },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 12,
    backgroundColor: '#0F766E',
  },
  headerTitle: { color: '#FFFFFF', fontWeight: '800', fontSize: 16 },
  headerSub: { color: '#CCFBF1', fontSize: 12, marginTop: 2 },
  logoutBtn: { backgroundColor: 'rgba(255,255,255,0.2)', paddingHorizontal: 10, paddingVertical: 6, borderRadius: 6 },
  logoutText: { color: '#FFFFFF', fontWeight: '700', fontSize: 12 },
  tabs: { flexDirection: 'row', backgroundColor: '#FFFFFF', borderBottomWidth: 1, borderBottomColor: '#E2E8F0' },
  tab: { flex: 1, paddingVertical: 12, alignItems: 'center', borderBottomWidth: 2, borderBottomColor: 'transparent' },
  tabActive: { borderBottomColor: '#0F766E' },
  tabText: { fontSize: 14, fontWeight: '600', color: '#64748B' },
  tabTextActive: { color: '#0F766E', fontWeight: '800' },
});
