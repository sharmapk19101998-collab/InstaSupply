import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Modal,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { CountdownBadge } from '../../components/CountdownBadge';
import { StatusPill } from '../../components/StatusPill';
import { parseRpcError } from '../../lib/errors';
import { formatInr, humanizeReason, isPast } from '../../lib/format';
import { newRequestId, supabase, triggerOutboxAndTimeouts } from '../../lib/supabase';
import { OrderItem, SubOrder } from '../../types/domain';

interface Props {
  shopId: string;
}

const REJECT_REASONS = ['Out of stock', 'Too busy', 'Item unavailable'];

export function ShopOrdersScreen({ shopId }: Props) {
  const [subOrders, setSubOrders] = useState<SubOrder[]>([]);
  const [itemsBySub, setItemsBySub] = useState<Map<string, OrderItem[]>>(new Map());
  const [pinsBySub, setPinsBySub] = useState<Map<string, { pickup_pin: string; manifest_version: number }>>(new Map());
  const [draftQty, setDraftQty] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [busySubId, setBusySubId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(Date.now());

  const [rejectModalSub, setRejectModalSub] = useState<SubOrder | null>(null);
  const [rejectReason, setRejectReason] = useState('Out of stock');

  const loadData = useCallback(async () => {
    const [subRes, pinRes] = await Promise.all([
      supabase
        .from('sub_orders')
        .select('*')
        .eq('shop_id', shopId)
        .in('status', ['pending_shop', 'accepted', 'ready_for_pickup'])
        .order('created_at', { ascending: false }),
      supabase
        .from('sub_order_pickup_pins')
        .select('sub_order_id, pickup_pin, manifest_version')
        .eq('shop_id', shopId),
    ]);

    const subs = (subRes.data ?? []) as SubOrder[];
    setSubOrders(subs);

    if (subs.length > 0) {
      const subIds = subs.map((s) => s.id);
      const { data: itemsData } = await supabase
        .from('order_items')
        .select('*')
        .in('sub_order_id', subIds)
        .order('created_at');

      const map = new Map<string, OrderItem[]>();
      const nextDrafts: Record<string, number> = {};
      for (const item of (itemsData ?? []) as OrderItem[]) {
        const arr = map.get(item.sub_order_id) ?? [];
        arr.push(item);
        map.set(item.sub_order_id, arr);
        nextDrafts[item.id] = item.packed_qty ?? item.accepted_qty ?? item.ordered_qty;
      }
      setItemsBySub(map);
      setDraftQty((prev) => ({ ...nextDrafts, ...prev }));
    } else {
      setItemsBySub(new Map());
    }

    const pinMap = new Map<string, { pickup_pin: string; manifest_version: number }>();
    for (const p of (pinRes.data ?? []) as Array<{
      sub_order_id: string;
      pickup_pin: string;
      manifest_version: number;
    }>) {
      pinMap.set(p.sub_order_id, { pickup_pin: p.pickup_pin, manifest_version: p.manifest_version });
    }
    setPinsBySub(pinMap);
    setLoading(false);
    setRefreshing(false);
  }, [shopId]);

  useEffect(() => {
    loadData();
    const timer = setInterval(() => setNowMs(Date.now()), 5000);
    const channel = supabase
      .channel(`shop-active-${shopId}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'sub_orders', filter: `shop_id=eq.${shopId}` }, () => loadData())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'sub_order_pickup_pins', filter: `shop_id=eq.${shopId}` }, () => loadData())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'order_items', filter: `shop_id=eq.${shopId}` }, () => loadData())
      .subscribe();

    return () => {
      clearInterval(timer);
      supabase.removeChannel(channel);
    };
  }, [loadData, shopId]);

  const adjustItemDraft = (item: OrderItem, delta: number, subStatus: string) => {
    const maxAllowed =
      subStatus === 'pending_shop'
        ? item.ordered_qty
        : (item.packed_qty ?? item.accepted_qty ?? item.ordered_qty);
    const current = draftQty[item.id] ?? maxAllowed;
    const next = Math.max(0, Math.min(maxAllowed, current + delta));
    setDraftQty((prev) => ({ ...prev, [item.id]: next }));
  };

  const handleAccept = async (sub: SubOrder) => {
    const items = itemsBySub.get(sub.id) ?? [];
    const payload = items.map((item) => ({
      order_item_id: item.id,
      accepted_qty: draftQty[item.id] ?? item.ordered_qty,
    }));

    setBusySubId(sub.id);
    try {
      const { error } = await supabase.rpc('shop_respond_sub_order', {
        p_sub_order_id: sub.id,
        p_action: 'accept',
        p_item_quantities: payload,
        p_reason: null,
        p_request_id: newRequestId(),
      });
      if (error) {
        Alert.alert('Cannot Accept', parseRpcError(error).message);
      } else {
        await triggerOutboxAndTimeouts();
      }
      // Clear stale drafts for updated items
      setDraftQty((prev) => {
        const copy = { ...prev };
        for (const i of items) delete copy[i.id];
        return copy;
      });
      await loadData();
    } finally {
      setBusySubId(null);
    }
  };

  const handleReject = async () => {
    const sub = rejectModalSub;
    if (!sub) return;
    setRejectModalSub(null);
    setBusySubId(sub.id);
    try {
      const { error } = await supabase.rpc('shop_respond_sub_order', {
        p_sub_order_id: sub.id,
        p_action: 'reject',
        p_item_quantities: null,
        p_reason: rejectReason.trim() || 'shop_rejected',
        p_request_id: newRequestId(),
      });
      if (error) {
        Alert.alert('Cannot Reject', parseRpcError(error).message);
      } else {
        await triggerOutboxAndTimeouts();
      }
      await loadData();
    } finally {
      setBusySubId(null);
    }
  };

  const handlePackReady = async (sub: SubOrder) => {
    const items = itemsBySub.get(sub.id) ?? [];
    const payload = items.map((item) => ({
      order_item_id: item.id,
      packed_qty: draftQty[item.id] ?? item.packed_qty ?? item.accepted_qty ?? item.ordered_qty,
    }));

    setBusySubId(sub.id);
    try {
      const { error } = await supabase.rpc('shop_mark_ready_or_update_packed', {
        p_sub_order_id: sub.id,
        p_item_quantities: payload,
        p_mark_ready: true,
        p_request_id: newRequestId(),
      });
      if (error) {
        Alert.alert('Cannot Save Packed List', parseRpcError(error).message);
      } else {
        await triggerOutboxAndTimeouts();
      }
      setDraftQty((prev) => {
        const copy = { ...prev };
        for (const i of items) delete copy[i.id];
        return copy;
      });
      await loadData();
    } finally {
      setBusySubId(null);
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
    <View style={styles.root}>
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
        {subOrders.length === 0 ? (
          <View style={styles.emptyCard}>
            <Text style={styles.emptyTitle}>No active orders</Text>
            <Text style={styles.emptySub}>Incoming customer slices appear here in real time once payment is captured.</Text>
          </View>
        ) : (
          subOrders.map((sub) => {
            const items = itemsBySub.get(sub.id) ?? [];
            const pinInfo = pinsBySub.get(sub.id);
            const isBusy = busySubId === sub.id;
            const isDelayed = sub.status === 'accepted' && isPast(sub.prep_target_at, nowMs);

            const estGross = items.reduce((acc, item) => {
              const q = draftQty[item.id] ?? item.packed_qty ?? item.accepted_qty ?? item.ordered_qty;
              return acc + q * item.unit_price_at_checkout;
            }, 0);
            const estFee = Math.round((estGross * 5) / 100);
            const estNet = estGross - estFee;

            return (
              <View key={sub.id} style={styles.card}>
                <View style={styles.rowBetween}>
                  <View>
                    <Text style={styles.subTitle}>Slice #{sub.id.slice(0, 8)}</Text>
                    <Text style={styles.metaText}>Bag Label: {sub.customer_first_name}</Text>
                  </View>
                  <View style={styles.badges}>
                    {isDelayed && <StatusPill status="delayed" label="DELAYED" />}
                    <StatusPill status={sub.status} />
                  </View>
                </View>

                {sub.status === 'pending_shop' && sub.accept_deadline_at && (
                  <CountdownBadge
                    deadlineIso={sub.accept_deadline_at}
                    prefix="Accept SLA"
                    onExpire={() => triggerOutboxAndTimeouts().then(loadData)}
                  />
                )}

                {sub.driver_first_name && (
                  <View style={styles.driverBanner}>
                    <Text style={styles.driverText}>
                      Driver: {sub.driver_first_name} ({sub.driver_milestone_label ?? 'Assigned'})
                    </Text>
                  </View>
                )}

                {sub.handoff_mismatch_flagged && (
                  <View style={styles.mismatchBox}>
                    <Text style={styles.mismatchTitle}>Driver Flagged Handoff Mismatch</Text>
                    <Text style={styles.mismatchSub}>
                      {sub.handoff_mismatch_note ?? 'Verify physical bag items and adjust quantities below.'}
                    </Text>
                  </View>
                )}

                {sub.status === 'ready_for_pickup' && pinInfo && (
                  <View style={styles.pinBox}>
                    <Text style={styles.pinLabel}>
                      4-Digit Pickup PIN (Manifest v{pinInfo.manifest_version})
                    </Text>
                    <Text style={styles.pinCode}>{pinInfo.pickup_pin}</Text>
                  </View>
                )}

                {items.map((item) => {
                  const maxQty =
                    sub.status === 'pending_shop'
                      ? item.ordered_qty
                      : (item.packed_qty ?? item.accepted_qty ?? item.ordered_qty);
                  const currentVal = draftQty[item.id] ?? maxQty;
                  return (
                    <View key={item.id} style={styles.itemRow}>
                      <View style={{ flex: 1 }}>
                        <Text style={styles.itemName}>{item.item_name}</Text>
                        <Text style={styles.metaText}>
                          {formatInr(item.unit_price_at_checkout)} · Ordered: {item.ordered_qty}
                          {item.accepted_qty !== null ? ` · Accepted: ${item.accepted_qty}` : ''}
                        </Text>
                      </View>
                      <View style={styles.qtyGroup}>
                        <TouchableOpacity
                          style={styles.qtyBtn}
                          disabled={isBusy || currentVal <= 0}
                          onPress={() => adjustItemDraft(item, -1, sub.status)}
                        >
                          <Text style={styles.qtyBtnText}>-</Text>
                        </TouchableOpacity>
                        <Text style={styles.qtyVal}>{currentVal}</Text>
                        <TouchableOpacity
                          style={[styles.qtyBtn, currentVal >= maxQty && { opacity: 0.35 }]}
                          disabled={isBusy || currentVal >= maxQty}
                          onPress={() => adjustItemDraft(item, 1, sub.status)}
                        >
                          <Text style={styles.qtyBtnText}>+</Text>
                        </TouchableOpacity>
                      </View>
                    </View>
                  );
                })}

                <View style={styles.estBox}>
                  <Text style={styles.estText}>
                    Est. Gross: {formatInr(estGross)} · 5% Fee: {formatInr(estFee)} ·{' '}
                    <Text style={{ fontWeight: '800', color: '#0F766E' }}>
                      Est. Net Owed: {formatInr(estNet)}
                    </Text>
                  </Text>
                </View>

                {sub.status === 'pending_shop' ? (
                  <View style={styles.actionRow}>
                    <TouchableOpacity
                      style={[styles.rejectBtn, isBusy && { opacity: 0.5 }]}
                      disabled={isBusy}
                      onPress={() => setRejectModalSub(sub)}
                    >
                      <Text style={styles.rejectText}>Reject Slice</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      style={[styles.acceptBtn, isBusy && { opacity: 0.5 }]}
                      disabled={isBusy}
                      onPress={() => handleAccept(sub)}
                    >
                      <Text style={styles.acceptText}>Accept Items</Text>
                    </TouchableOpacity>
                  </View>
                ) : (
                  <TouchableOpacity
                    style={[styles.acceptBtn, isBusy && { opacity: 0.5 }]}
                    disabled={isBusy}
                    onPress={() => handlePackReady(sub)}
                  >
                    <Text style={styles.acceptText}>
                      {sub.status === 'ready_for_pickup'
                        ? 'Save Packed Qty & Rotate PIN'
                        : 'Pack & Mark Ready for Pickup'}
                    </Text>
                  </TouchableOpacity>
                )}
              </View>
            );
          })
        )}
      </ScrollView>

      <Modal
        visible={Boolean(rejectModalSub)}
        transparent
        animationType="fade"
        onRequestClose={() => setRejectModalSub(null)}
      >
        <View style={styles.overlay}>
          <View style={styles.dialog}>
            <Text style={styles.subTitle}>Reject Sub-Order</Text>
            <View style={styles.badges}>
              {REJECT_REASONS.map((r) => (
                <TouchableOpacity
                  key={r}
                  style={[styles.reasonChip, rejectReason === r && styles.reasonChipActive]}
                  onPress={() => setRejectReason(r)}
                >
                  <Text style={[styles.reasonText, rejectReason === r && { color: '#FFFFFF' }]}>
                    {r}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>
            <TextInput
              style={styles.input}
              value={rejectReason}
              onChangeText={setRejectReason}
              placeholder="Reason"
            />
            <View style={styles.actionRow}>
              <TouchableOpacity
                style={styles.cancelModalBtn}
                onPress={() => setRejectModalSub(null)}
              >
                <Text style={styles.cancelModalText}>Back</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.rejectBtn} onPress={handleReject}>
                <Text style={styles.rejectText}>Confirm Reject</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#F8FAFC' },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  scroll: { padding: 12, gap: 12, paddingBottom: 30 },
  emptyCard: { backgroundColor: '#FFFFFF', padding: 24, borderRadius: 12, alignItems: 'center', borderWidth: 1, borderColor: '#E2E8F0' },
  emptyTitle: { fontSize: 16, fontWeight: '700', color: '#0F172A' },
  emptySub: { fontSize: 13, color: '#64748B', marginTop: 4, textAlign: 'center' },
  card: { backgroundColor: '#FFFFFF', borderRadius: 12, padding: 14, borderWidth: 1, borderColor: '#E2E8F0', gap: 10 },
  rowBetween: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  badges: { flexDirection: 'row', gap: 6, flexWrap: 'wrap' },
  subTitle: { fontSize: 16, fontWeight: '800', color: '#0F172A' },
  metaText: { fontSize: 12, color: '#64748B', marginTop: 2 },
  driverBanner: { backgroundColor: '#ECFEFF', padding: 8, borderRadius: 8 },
  driverText: { fontSize: 13, fontWeight: '700', color: '#155E75' },
  mismatchBox: { backgroundColor: '#FEF2F2', padding: 10, borderRadius: 8, borderWidth: 1, borderColor: '#FCA5A5' },
  mismatchTitle: { fontSize: 13, fontWeight: '800', color: '#991B1B' },
  mismatchSub: { fontSize: 12, color: '#7F1D1D', marginTop: 2 },
  pinBox: { backgroundColor: '#ECFDF5', padding: 12, borderRadius: 10, alignItems: 'center', borderWidth: 1, borderColor: '#6EE7B7' },
  pinLabel: { fontSize: 11, fontWeight: '700', color: '#065F46' },
  pinCode: { fontSize: 28, fontWeight: '900', color: '#047857', letterSpacing: 6, marginTop: 2 },
  itemRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingTop: 8, borderTopWidth: 1, borderTopColor: '#F1F5F9', gap: 10 },
  itemName: { fontSize: 14, fontWeight: '700', color: '#0F172A' },
  qtyGroup: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  qtyBtn: { width: 30, height: 30, borderRadius: 8, backgroundColor: '#0F766E', alignItems: 'center', justifyContent: 'center' },
  qtyBtnText: { color: '#FFFFFF', fontWeight: '800', fontSize: 16 },
  qtyVal: { fontWeight: '800', fontSize: 14, minWidth: 20, textAlign: 'center' },
  estBox: { backgroundColor: '#F8FAFC', padding: 8, borderRadius: 8 },
  estText: { fontSize: 12, color: '#334155' },
  actionRow: { flexDirection: 'row', gap: 10 },
  rejectBtn: { flex: 1, backgroundColor: '#FEE2E2', paddingVertical: 11, borderRadius: 8, alignItems: 'center' },
  rejectText: { color: '#991B1B', fontWeight: '800', fontSize: 13 },
  acceptBtn: { flex: 1, backgroundColor: '#0F766E', paddingVertical: 11, borderRadius: 8, alignItems: 'center' },
  acceptText: { color: '#FFFFFF', fontWeight: '800', fontSize: 13 },
  overlay: { flex: 1, backgroundColor: 'rgba(15, 23, 42, 0.55)', justifyContent: 'center', padding: 20 },
  dialog: { backgroundColor: '#FFFFFF', borderRadius: 14, padding: 18, gap: 12 },
  reasonChip: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, backgroundColor: '#F1F5F9' },
  reasonChipActive: { backgroundColor: '#991B1B' },
  reasonText: { fontSize: 12, fontWeight: '700', color: '#334155' },
  input: { borderWidth: 1, borderColor: '#CBD5E1', borderRadius: 8, padding: 10 },
  cancelModalBtn: { flex: 1, backgroundColor: '#F1F5F9', paddingVertical: 11, borderRadius: 8, alignItems: 'center' },
  cancelModalText: { color: '#334155', fontWeight: '700' },
});
