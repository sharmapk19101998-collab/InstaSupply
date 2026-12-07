import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, RefreshControl, ScrollView, StyleSheet, Text, View } from 'react-native';
import { StatusPill } from '../../components/StatusPill';
import { formatInr, formatTimeShort, humanizeReason } from '../../lib/format';
import { supabase } from '../../lib/supabase';
import { OrderItem, ShopLedgerEntry, SubOrder } from '../../types/domain';

interface Props {
  shopId: string;
}

export function ShopHistoryLedgerScreen({ shopId }: Props) {
  const [subs, setSubs] = useState<SubOrder[]>([]);
  const [ledgerBySub, setLedgerBySub] = useState<Map<string, ShopLedgerEntry>>(new Map());
  const [itemsBySub, setItemsBySub] = useState<Map<string, OrderItem[]>>(new Map());
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const loadData = useCallback(async () => {
    const [subRes, ledRes] = await Promise.all([
      supabase
        .from('sub_orders')
        .select('*')
        .eq('shop_id', shopId)
        .in('status', ['handed_over', 'rejected', 'cancelled'])
        .order('created_at', { ascending: false }),
      supabase
        .from('shop_ledger_entries')
        .select('*')
        .eq('shop_id', shopId)
        .order('created_at', { ascending: false }),
    ]);

    const subRows = (subRes.data ?? []) as SubOrder[];
    setSubs(subRows);

    const ledMap = new Map<string, ShopLedgerEntry>();
    for (const l of (ledRes.data ?? []) as ShopLedgerEntry[]) {
      ledMap.set(l.sub_order_id, l);
    }
    setLedgerBySub(ledMap);

    if (subRows.length > 0) {
      const { data: itemData } = await supabase
        .from('order_items')
        .select('*')
        .in('sub_order_id', subRows.map((s) => s.id));
      const imap = new Map<string, OrderItem[]>();
      for (const i of (itemData ?? []) as OrderItem[]) {
        const arr = imap.get(i.sub_order_id) ?? [];
        arr.push(i);
        imap.set(i.sub_order_id, arr);
      }
      setItemsBySub(imap);
    }

    setLoading(false);
    setRefreshing(false);
  }, [shopId]);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const totalOwedPaise = useMemo(() => {
    let total = 0;
    ledgerBySub.forEach((l) => {
      total += l.shop_net_owed_paise;
    });
    return total;
  }, [ledgerBySub]);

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
            loadData();
          }}
        />
      }
    >
      <View style={styles.balanceCard}>
        <Text style={styles.balanceLabel}>Total Locked Amount Owed to Shop (95%)</Text>
        <Text style={styles.balanceVal}>{formatInr(totalOwedPaise)}</Text>
        <Text style={styles.balanceSub}>
          Computed strictly from confirmed handed-over items (0% delivery fee, 5% platform fee).
        </Text>
      </View>

      {subs.map((sub) => {
        const ledger = ledgerBySub.get(sub.id);
        const items = itemsBySub.get(sub.id) ?? [];
        return (
          <View key={sub.id} style={styles.card}>
            <View style={styles.rowBetween}>
              <Text style={styles.subTitle}>Slice #{sub.id.slice(0, 8)}</Text>
              <StatusPill status={sub.status} />
            </View>
            <Text style={styles.metaText}>
              {formatTimeShort(sub.created_at)}
              {sub.failure_reason ? ` · ${humanizeReason(sub.failure_reason)}` : ''}
            </Text>

            {items.map((item) => (
              <Text key={item.id} style={styles.itemLine}>
                {item.item_name}: Ordered {item.ordered_qty} → Handed over{' '}
                {item.handed_over_qty ?? 0}
              </Text>
            ))}

            {ledger ? (
              <View style={styles.ledgerBox}>
                <Text style={styles.ledgerText}>
                  Gross: {formatInr(ledger.gross_handed_over_paise)} · 5% Fee: -
                  {formatInr(ledger.platform_fee_paise)}
                </Text>
                <Text style={styles.owedText}>
                  Shop Net Owed: {formatInr(ledger.shop_net_owed_paise)}
                </Text>
              </View>
            ) : (
              <Text style={styles.zeroOwed}>Owed: ₹0 (no pickup handoff occurred)</Text>
            )}
          </View>
        );
      })}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  scroll: { padding: 12, gap: 12, paddingBottom: 30 },
  balanceCard: { backgroundColor: '#0F766E', borderRadius: 12, padding: 16, gap: 4 },
  balanceLabel: { color: '#CCFBF1', fontSize: 12, fontWeight: '700' },
  balanceVal: { color: '#FFFFFF', fontSize: 28, fontWeight: '900' },
  balanceSub: { color: '#99F6E4', fontSize: 11 },
  card: { backgroundColor: '#FFFFFF', borderRadius: 12, padding: 14, borderWidth: 1, borderColor: '#E2E8F0', gap: 6 },
  rowBetween: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  subTitle: { fontSize: 15, fontWeight: '800', color: '#0F172A' },
  metaText: { fontSize: 12, color: '#64748B' },
  itemLine: { fontSize: 12, color: '#334155' },
  ledgerBox: { backgroundColor: '#ECFDF5', padding: 10, borderRadius: 8, marginTop: 4, gap: 2 },
  ledgerText: { fontSize: 12, color: '#065F46' },
  owedText: { fontSize: 14, fontWeight: '800', color: '#047857' },
  zeroOwed: { fontSize: 13, fontWeight: '700', color: '#64748B', marginTop: 4 },
});
