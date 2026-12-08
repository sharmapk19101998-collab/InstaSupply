import { StatusBar } from 'expo-status-bar';
import React, { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, Alert, StyleSheet, Switch, Text, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { parseRpcError } from '../../lib/errors';
import { supabase } from '../../lib/supabase';
import { DriverJob, Profile } from '../../types/domain';
import { DriverActiveScreen } from './DriverActiveScreen';
import { DriverHistoryScreen } from './DriverHistoryScreen';
import { DriverJobsScreen } from './DriverJobsScreen';

export function DriverShell({ profile }: { profile: Profile }) {
  const insets = useSafeAreaInsets();
  const [isOnline, setIsOnline] = useState(true);
  const [activeJob, setActiveJob] = useState<DriverJob | null>(null);
  const [tab, setTab] = useState<'work' | 'history'>('work');
  const [loading, setLoading] = useState(true);

  const loadDriverState = useCallback(async () => {
    const [drvRes, jobRes] = await Promise.all([
      supabase.from('drivers').select('is_online').eq('user_id', profile.id).single(),
      supabase
        .from('driver_jobs')
        .select('*')
        .eq('driver_id', profile.id)
        .in('status', ['driver_assigned', 'out_for_delivery'])
        .maybeSingle(),
    ]);
    if (drvRes.data) setIsOnline(Boolean(drvRes.data.is_online));
    setActiveJob((jobRes.data as DriverJob) ?? null);
    setLoading(false);
  }, [profile.id]);

  useEffect(() => {
    loadDriverState();
  }, [loadDriverState]);

  const toggleOnline = async (next: boolean) => {
    const { error } = await supabase.rpc('driver_toggle_online', { p_is_online: next });
    if (error) {
      Alert.alert('Error', parseRpcError(error).message);
    } else {
      setIsOnline(next);
    }
  };

  if (loading) {
    return (
      <View style={styles.root}>
        <StatusBar style="light" />
        <View style={{ height: insets.top, backgroundColor: '#155E75' }} />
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
          <Text style={styles.headerTitle}>{profile.full_name} (Driver)</Text>
          <Text style={styles.headerSub}>{activeJob ? 'On Active Delivery' : 'Ready for Dispatch'}</Text>
        </View>
        <View style={styles.toggleRow}>
          <Text style={styles.toggleText}>{isOnline ? 'ONLINE' : 'OFFLINE'}</Text>
          <Switch value={isOnline} onValueChange={toggleOnline} />
        </View>
        <TouchableOpacity onPress={() => supabase.auth.signOut()} style={styles.logoutBtn}>
          <Text style={styles.logoutText}>Sign Out</Text>
        </TouchableOpacity>
      </View>

      <View style={styles.tabs}>
        <TouchableOpacity
          style={[styles.tab, tab === 'work' && styles.tabActive]}
          onPress={() => setTab('work')}
        >
          <Text style={[styles.tabText, tab === 'work' && styles.tabTextActive]}>
            {activeJob ? 'Active Delivery' : 'Available Jobs'}
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.tab, tab === 'history' && styles.tabActive]}
          onPress={() => setTab('history')}
        >
          <Text style={[styles.tabText, tab === 'history' && styles.tabTextActive]}>
            History
          </Text>
        </TouchableOpacity>
      </View>

      {tab === 'history' ? (
        <DriverHistoryScreen driverId={profile.id} />
      ) : activeJob ? (
        <DriverActiveScreen job={activeJob} onRefresh={loadDriverState} />
      ) : (
        <DriverJobsScreen driverId={profile.id} isOnline={isOnline} onClaimed={loadDriverState} />
      )}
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
    backgroundColor: '#155E75',
    gap: 10,
  },
  headerTitle: { color: '#FFFFFF', fontWeight: '800', fontSize: 15 },
  headerSub: { color: '#CFFAFE', fontSize: 12 },
  toggleRow: { flexDirection: 'row', alignItems: 'center', gap: 4 },
  toggleText: { color: '#FFFFFF', fontWeight: '700', fontSize: 11 },
  logoutBtn: { backgroundColor: 'rgba(255,255,255,0.2)', paddingHorizontal: 10, paddingVertical: 6, borderRadius: 6 },
  logoutText: { color: '#FFFFFF', fontWeight: '700', fontSize: 12 },
  tabs: { flexDirection: 'row', backgroundColor: '#FFFFFF', borderBottomWidth: 1, borderBottomColor: '#E2E8F0' },
  tab: { flex: 1, paddingVertical: 12, alignItems: 'center', borderBottomWidth: 2, borderBottomColor: 'transparent' },
  tabActive: { borderBottomColor: '#155E75' },
  tabText: { fontSize: 13, fontWeight: '600', color: '#64748B' },
  tabTextActive: { color: '#0F172A', fontWeight: '800' },
});
