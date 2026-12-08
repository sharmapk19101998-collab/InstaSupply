import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { StatusPill } from '../../components/StatusPill';
import { formatInr, formatTimeShort } from '../../lib/format';
import { supabase } from '../../lib/supabase';
import { CustomerOrder, CustomerRefundEntry, OrderStatus } from '../../types/domain';
import { OrderTrackingScreen } from './OrderTrackingScreen';

const TERMINAL_ORDER_STATUSES: ReadonlySet<OrderStatus> = new Set([
  'delivered',
  'cancelled',
  'delivery_failed',
  'payment_failed',
]);

interface Props {
  customerId: string;
  selectedOrderId: string | null;
  onSelectOrder: (id: string | null) => void;
}

export function CustomerOrdersScreen({ customerId, selectedOrderId, onSelectOrder }: Props) {
  const [orders, setOrders] = useState<CustomerOrder[]>([]);
  const [refundsByOrder, setRefundsByOrder] = useState<Map<string, number>>(new Map());
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const loadOrders = useCallback(async () => {
    const [ordRes, refRes] = await Promise.all([
      supabase
        .from('orders')
        .select('*')
        .eq('customer_id', customerId)
        .order('created_at', { ascending: false }),
      supabase
        .from('customer_refund_entries')
        .select('order_id, amount_paise')
        .eq('customer_id', customerId),
    ]);

    if (ordRes.data) setOrders(ordRes.data as CustomerOrder[]);
    if (refRes.data) {
      const map = new Map<string, number>();
      for (const r of refRes.data as Pick<CustomerRefundEntry, 'order_id' | 'amount_paise'>[]) {
        map.set(r.order_id, (map.get(r.order_id) ?? 0) + r.amount_paise);
      }
      setRefundsByOrder(map);
    }
    setLoading(false);
    setRefreshing(false);
  }, [customerId]);

  useEffect(() => {
    loadOrders();
    const channel = supabase
      .channel(`customer-orders-list-${customerId}`)
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'orders', filter: `customer_id=eq.${customerId}` },
        () => loadOrders(),
      )
      .subscribe();
    return () => {
      supabase.removeChannel(channel);
    };
  }, [loadOrders, customerId]);

  if (selectedOrderId) {
    return (
      <OrderTrackingScreen
        orderId={selectedOrderId}
        customerId={customerId}
        onBack={() => {
          onSelectOrder(null);
          loadOrders();
        }}
      />
    );
  }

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
            loadOrders();
          }}
        />
      }
    >
      {orders.length === 0 ? (
        <View style={styles.emptyCard}>
          <Text style={styles.emptyTitle}>No orders yet</Text>
          <Text style={styles.emptySub}>Add items from any shop to place your first order.</Text>
        </View>
      ) : (
        orders.map((order) => {
          const refunded = refundsByOrder.get(order.id) ?? 0;
          const netPaid = Math.max(order.captured_paise - refunded, 0);
          return (
            <TouchableOpacity
              key={order.id}
              style={styles.card}
              onPress={() => onSelectOrder(order.id)}
            >
              <View style={styles.rowBetween}>
                <Text style={styles.orderId}>Order #{order.id.slice(0, 8)}</Text>
                <StatusPill status={order.status} />
              </View>
              <Text style={styles.meta}>
                Placed {formatTimeShort(order.created_at)} · {order.delivery_neighborhood}
              </Text>
              <View style={styles.rowBetween}>
                <Text style={styles.netPaid}>
                  Net Paid: {formatInr(netPaid)}
                  {refunded > 0 ? ` (Refunded ${formatInr(refunded)})` : ''}
                </Text>
                <Text style={styles.viewLink}>
                  {TERMINAL_ORDER_STATUSES.has(order.status) ? 'View Details →' : 'Track →'}
                </Text>
              </View>
            </TouchableOpacity>
          );
        })
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  scroll: { padding: 12, gap: 10 },
  emptyCard: { backgroundColor: '#FFFFFF', padding: 24, borderRadius: 12, alignItems: 'center', borderWidth: 1, borderColor: '#E2E8F0' },
  emptyTitle: { fontSize: 16, fontWeight: '700', color: '#0F172A' },
  emptySub: { fontSize: 13, color: '#64748B', marginTop: 4 },
  card: { backgroundColor: '#FFFFFF', borderRadius: 12, padding: 14, borderWidth: 1, borderColor: '#E2E8F0', gap: 6 },
  rowBetween: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  orderId: { fontSize: 15, fontWeight: '800', color: '#0F172A' },
  meta: { fontSize: 12, color: '#64748B' },
  netPaid: { fontSize: 13, fontWeight: '700', color: '#0F766E' },
  viewLink: { fontSize: 13, fontWeight: '700', color: '#0F766E' },
});
