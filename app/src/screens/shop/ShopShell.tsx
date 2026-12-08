import { StatusBar } from 'expo-status-bar';
import React, { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Alert, StyleSheet, Switch, Text, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { parseRpcError } from '../../lib/errors';
import { supabase } from '../../lib/supabase';
import { Profile, Shop } from '../../types/domain';
import { ShopCatalogScreen } from './ShopCatalogScreen';
import { ShopHistoryLedgerScreen } from './ShopHistoryLedgerScreen';
import { ShopOrdersScreen } from './ShopOrdersScreen';

export function ShopShell({ profile }: { profile: Profile }) {
  const insets = useSafeAreaInsets();
  const [shop, setShop] = useState<Shop | null>(null);
  const [tab, setTab] = useState<'active' | 'history' | 'stock'>('active');

  const loadShop = useCallback(async () => {
    const { data } = await supabase
      .from('shops')
      .select('*')
      .eq('owner_id', profile.id)
      .single();
    if (data) setShop(data as Shop);
  }, [profile.id]);

  useEffect(() => {
    loadShop();
  }, [loadShop]);

  const toggleOpen = async (next: boolean) => {
    const { error } = await supabase.rpc('shop_toggle_open', { p_is_open: next });
    if (error) {
      Alert.alert('Error', parseRpcError(error).message);
    } else {
      await loadShop();
    }
  };

  if (!shop) {
    return (
      <View style={styles.root}>
        <StatusBar style="light" />
        <View style={{ height: insets.top, backgroundColor: '#1E293B' }} />
        <View style={styles.center}>
          <ActivityIndicator size="large" color="#0F766E" />
        </View>
      </View>
    );
  }

  return (
    <View style={styles.root}>
      <StatusBar style="light" />
      <View style={[styles.header, { paddingTop: insets.top + 12 }]}>
        <View style={{ flex: 1 }}>
          <Text style={styles.headerTitle}>{shop.name}</Text>
          <Text style={styles.headerSub}>{shop.category} · Shop Dashboard</Text>
        </View>
        <View style={styles.openToggle}>
          <Text style={styles.openText}>{shop.is_open ? 'OPEN' : 'CLOSED'}</Text>
          <Switch
            value={shop.is_open}
            onValueChange={toggleOpen}
            trackColor={{ false: '#FCA5A5', true: '#5EEAD4' }}
          />
        </View>
        <TouchableOpacity onPress={() => supabase.auth.signOut()} style={styles.logoutBtn}>
          <Text style={styles.logoutText}>Sign Out</Text>
        </TouchableOpacity>
      </View>

      <View style={styles.tabs}>
        {(['active', 'history', 'stock'] as const).map((t) => (
          <TouchableOpacity
            key={t}
            style={[styles.tab, tab === t && styles.tabActive]}
            onPress={() => setTab(t)}
          >
            <Text style={[styles.tabText, tab === t && styles.tabTextActive]}>
              {t === 'active' ? 'Active' : t === 'history' ? 'History & Ledger' : 'Stock'}
            </Text>
          </TouchableOpacity>
        ))}
      </View>

      {tab === 'active' && <ShopOrdersScreen shopId={shop.id} />}
      {tab === 'history' && <ShopHistoryLedgerScreen shopId={shop.id} />}
      {tab === 'stock' && <ShopCatalogScreen shopId={shop.id} />}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#F8FAFC' },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingHorizontal: 14,
    paddingVertical: 12,
    backgroundColor: '#1E293B',
    gap: 10,
  },
  headerTitle: { color: '#FFFFFF', fontWeight: '800', fontSize: 15 },
  headerSub: { color: '#94A3B8', fontSize: 12 },
  openToggle: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  openText: { color: '#FFFFFF', fontWeight: '700', fontSize: 11 },
  logoutBtn: { backgroundColor: 'rgba(255,255,255,0.16)', paddingHorizontal: 10, paddingVertical: 6, borderRadius: 6 },
  logoutText: { color: '#FFFFFF', fontWeight: '700', fontSize: 12 },
  tabs: { flexDirection: 'row', backgroundColor: '#FFFFFF', borderBottomWidth: 1, borderBottomColor: '#E2E8F0' },
  tab: { flex: 1, paddingVertical: 12, alignItems: 'center', borderBottomWidth: 2, borderBottomColor: 'transparent' },
  tabActive: { borderBottomColor: '#1E293B' },
  tabText: { fontSize: 13, fontWeight: '600', color: '#64748B' },
  tabTextActive: { color: '#0F172A', fontWeight: '800' },
});
