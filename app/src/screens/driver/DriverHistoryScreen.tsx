import React, { useCallback, useEffect, useState } from 'react';
import { RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { StatusPill } from '../../components/StatusPill';
import { formatInr, formatTimeShort } from '../../lib/format';
import { supabase } from '../../lib/supabase';
import { DriverJob } from '../../types/domain';

export function DriverHistoryScreen({ driverId }: { driverId: string }) {
  const [jobs, setJobs] = useState<DriverJob[]>([]);
  const [refreshing, setRefreshing] = useState(false);

  const loadHistory = useCallback(async () => {
    const { data } = await supabase
      .from('driver_jobs')
      .select('*')
      .eq('driver_id', driverId)
      .in('status', ['delivered', 'cancelled', 'delivery_failed'])
      .order('created_at', { ascending: false });

    setJobs((data ?? []) as DriverJob[]);
    setRefreshing(false);
  }, [driverId]);

  useEffect(() => {
    loadHistory();
  }, [loadHistory]);

  const totalEarned = jobs.reduce((acc, j) => acc + j.driver_fee_paise, 0);

  return (
    <ScrollView
      contentContainerStyle={styles.scroll}
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={() => {
            setRefreshing(true);
            loadHistory();
          }}
        />
      }
    >
      <View style={styles.summary}>
        <Text style={styles.sumLabel}>Total Delivery Earnings</Text>
        <Text style={styles.sumVal}>{formatInr(totalEarned)}</Text>
      </View>

      {jobs.map((j) => (
        <View key={j.order_id} style={styles.card}>
          <View style={styles.rowBetween}>
            <Text style={styles.title}>Order #{j.order_id.slice(0, 8)}</Text>
            <StatusPill status={j.status} />
          </View>
          <Text style={styles.meta}>
            {formatTimeShort(j.completed_at ?? j.created_at)} · Shops:{' '}
            {j.shop_names_summary.map((s) => s.name).join(', ')}
          </Text>
          <Text style={styles.fee}>Earned: {formatInr(j.driver_fee_paise)}</Text>
        </View>
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: { padding: 12, gap: 10 },
  summary: { backgroundColor: '#155E75', borderRadius: 12, padding: 16 },
  sumLabel: { color: '#CFFAFE', fontSize: 12, fontWeight: '700' },
  sumVal: { color: '#FFFFFF', fontSize: 26, fontWeight: '900', marginTop: 2 },
  card: { backgroundColor: '#FFFFFF', borderRadius: 12, padding: 14, borderWidth: 1, borderColor: '#E2E8F0', gap: 4 },
  rowBetween: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  title: { fontSize: 15, fontWeight: '800', color: '#0F172A' },
  meta: { fontSize: 12, color: '#64748B' },
  fee: { fontSize: 13, fontWeight: '800', color: '#0F766E', marginTop: 2 },
});
