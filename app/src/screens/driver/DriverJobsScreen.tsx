import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { CountdownBadge } from '../../components/CountdownBadge';
import { parseRpcError } from '../../lib/errors';
import { formatInr } from '../../lib/format';
import { newRequestId, supabase, triggerOutboxAndTimeouts } from '../../lib/supabase';
import { DriverJob } from '../../types/domain';

interface Props {
  driverId: string;
  isOnline: boolean;
  onClaimed: () => void;
}

export function DriverJobsScreen({ driverId, isOnline, onClaimed }: Props) {
  const [jobs, setJobs] = useState<DriverJob[]>([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [claimingId, setClaimingId] = useState<string | null>(null);

  const loadJobs = useCallback(async () => {
    const { data } = await supabase
      .from('driver_jobs')
      .select('*')
      .eq('status', 'preparing')
      .is('driver_id', null)
      .order('created_at', { ascending: false });

    setJobs((data ?? []) as DriverJob[]);
    setLoading(false);
    setRefreshing(false);
  }, []);

  useEffect(() => {
    loadJobs();
    const channel = supabase
      .channel(`driver-feed-${driverId}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'driver_jobs' }, () => loadJobs())
      .subscribe();
    return () => {
      supabase.removeChannel(channel);
    };
  }, [loadJobs, driverId]);

  const handleClaim = async (orderId: string) => {
    setClaimingId(orderId);
    try {
      const { error } = await supabase.rpc('driver_claim_job', {
        p_order_id: orderId,
        p_request_id: newRequestId(),
      });
      if (error) {
        Alert.alert('Cannot Claim Job', parseRpcError(error).message);
        await loadJobs();
      } else {
        onClaimed();
      }
    } finally {
      setClaimingId(null);
    }
  };

  if (loading) {
    return (
      <View style={styles.center}>
        <ActivityIndicator size="large" color="#0F766E" />
      </View>
    );
  }

  return (
    <ScrollView
      contentContainerStyle={styles.scroll}
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={() => {
            setRefreshing(true);
            loadJobs();
          }}
        />
      }
    >
      {!isOnline && (
        <View style={styles.offlineBanner}>
          <Text style={styles.offlineText}>
            You are OFFLINE. Switch online above to view and claim available delivery jobs.
          </Text>
        </View>
      )}

      {jobs.length === 0 ? (
        <View style={styles.emptyCard}>
          <Text style={styles.emptyTitle}>No available jobs right now</Text>
          <Text style={styles.emptySub}>
            Orders appear once every shop in the order has responded with at least one accepted slice.
          </Text>
        </View>
      ) : (
        jobs.map((job) => (
          <View key={job.order_id} style={styles.card}>
            <View style={styles.rowBetween}>
              <Text style={styles.title}>
                {job.stop_count} Stop{job.stop_count > 1 ? 's' : ''} · {job.total_item_count} item
                {job.total_item_count > 1 ? 's' : ''}
              </Text>
              <Text style={styles.fee}>{formatInr(job.delivery_fee_paise)} Fee</Text>
            </View>
            <Text style={styles.area}>Deliver to: {job.delivery_neighborhood}</Text>

            {job.driver_assign_deadline_at && (
              <CountdownBadge
                deadlineIso={job.driver_assign_deadline_at}
                prefix="Claim window"
                onExpire={() => triggerOutboxAndTimeouts().then(loadJobs)}
              />
            )}

            <View style={styles.stopList}>
              {job.shop_names_summary.map((s) => (
                <Text key={s.shop_id} style={styles.stopLine}>
                  • {s.name}
                  {s.address ? ` — ${s.address}` : ''}
                </Text>
              ))}
            </View>

            <TouchableOpacity
              style={[styles.claimBtn, claimingId === job.order_id && { opacity: 0.5 }]}
              disabled={claimingId === job.order_id}
              onPress={() => handleClaim(job.order_id)}
            >
              <Text style={styles.claimText}>
                {claimingId === job.order_id ? 'Claiming...' : 'Accept Delivery'}
              </Text>
            </TouchableOpacity>
          </View>
        ))
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  scroll: { padding: 12, gap: 12 },
  offlineBanner: { backgroundColor: '#FEF3C7', padding: 12, borderRadius: 10 },
  offlineText: { color: '#92400E', fontWeight: '700', fontSize: 13 },
  emptyCard: { backgroundColor: '#FFFFFF', padding: 24, borderRadius: 12, alignItems: 'center', borderWidth: 1, borderColor: '#E2E8F0' },
  emptyTitle: { fontSize: 16, fontWeight: '700', color: '#0F172A' },
  emptySub: { fontSize: 13, color: '#64748B', marginTop: 4, textAlign: 'center' },
  card: { backgroundColor: '#FFFFFF', borderRadius: 12, padding: 14, borderWidth: 1, borderColor: '#E2E8F0', gap: 8 },
  rowBetween: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  title: { fontSize: 16, fontWeight: '800', color: '#0F172A' },
  fee: { fontSize: 16, fontWeight: '800', color: '#0F766E' },
  area: { fontSize: 13, fontWeight: '600', color: '#334155' },
  stopList: { backgroundColor: '#F8FAFC', padding: 10, borderRadius: 8, gap: 4 },
  stopLine: { fontSize: 12, color: '#334155' },
  claimBtn: { backgroundColor: '#0F766E', borderRadius: 8, paddingVertical: 12, alignItems: 'center', marginTop: 4 },
  claimText: { color: '#FFFFFF', fontWeight: '800', fontSize: 14 },
});
