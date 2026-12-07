import * as ImagePicker from 'expo-image-picker';
import React, { useCallback, useEffect, useMemo, useState } from 'react';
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
import { formatInr, formatTimeShort, humanizeReason, isPast } from '../../lib/format';
import { newRequestId, supabase, triggerOutboxAndTimeouts } from '../../lib/supabase';
import {
  CustomerOrder,
  CustomerRefundEntry,
  OrderDispute,
  OrderItem,
  Shop,
  SubOrder,
} from '../../types/domain';

interface Props {
  orderId: string;
  customerId: string;
  onBack: () => void;
}

export function OrderTrackingScreen({ orderId, customerId, onBack }: Props) {
  const [order, setOrder] = useState<CustomerOrder | null>(null);
  const [subOrders, setSubOrders] = useState<SubOrder[]>([]);
  const [items, setItems] = useState<OrderItem[]>([]);
  const [shops, setShops] = useState<Map<string, Shop>>(new Map());
  const [refunds, setRefunds] = useState<CustomerRefundEntry[]>([]);
  const [deliveryPin, setDeliveryPin] = useState<string | null>(null);
  const [dispute, setDispute] = useState<OrderDispute | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [nowMs, setNowMs] = useState(Date.now());

  // Dispute modal state
  const [disputeModalOpen, setDisputeModalOpen] = useState(false);
  const [disputeNote, setDisputeNote] = useState('');
  const [disputeLines, setDisputeLines] = useState<
    Record<string, { selected: boolean; issueType: 'missing' | 'damaged' | 'wrong_item'; qty: number }>
  >({});
  const [uploadedPaths, setUploadedPaths] = useState<string[]>([]);
  const [uploadingPhoto, setUploadingPhoto] = useState(false);
  const [submittingDispute, setSubmittingDispute] = useState(false);

  const loadOrder = useCallback(async () => {
    const [orderRes, subRes, itemRes, shopRes, refRes, pinRes, dispRes] = await Promise.all([
      supabase.from('orders').select('*').eq('id', orderId).single(),
      supabase.from('sub_orders').select('*').eq('order_id', orderId).order('created_at'),
      supabase.from('order_items').select('*').eq('order_id', orderId).order('created_at'),
      supabase.from('shops').select('*'),
      supabase.from('customer_refund_entries').select('*').eq('order_id', orderId).order('created_at'),
      supabase.from('order_delivery_pins').select('delivery_pin').eq('order_id', orderId).maybeSingle(),
      supabase.from('order_disputes').select('*').eq('order_id', orderId).maybeSingle(),
    ]);

    if (orderRes.data) setOrder(orderRes.data as CustomerOrder);
    if (subRes.data) setSubOrders(subRes.data as SubOrder[]);
    if (itemRes.data) setItems(itemRes.data as OrderItem[]);
    if (shopRes.data) {
      setShops(new Map((shopRes.data as Shop[]).map((s) => [s.id, s])));
    }
    if (refRes.data) setRefunds(refRes.data as CustomerRefundEntry[]);
    setDeliveryPin(pinRes.data?.delivery_pin ?? null);
    setDispute((dispRes.data as OrderDispute) ?? null);
    setLoading(false);
    setRefreshing(false);
  }, [orderId]);

  useEffect(() => {
    loadOrder();
    const timer = setInterval(() => setNowMs(Date.now()), 5000);
    const channel = supabase
      .channel(`customer-order-${orderId}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'orders', filter: `id=eq.${orderId}` }, () => loadOrder())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'sub_orders', filter: `order_id=eq.${orderId}` }, () => loadOrder())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'order_items', filter: `order_id=eq.${orderId}` }, () => loadOrder())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'order_delivery_pins', filter: `order_id=eq.${orderId}` }, () => loadOrder())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'customer_refund_entries', filter: `order_id=eq.${orderId}` }, () => loadOrder())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'order_disputes', filter: `order_id=eq.${orderId}` }, () => loadOrder())
      .subscribe();

    return () => {
      clearInterval(timer);
      supabase.removeChannel(channel);
    };
  }, [loadOrder, orderId]);

  const totalRefundedPaise = useMemo(
    () => refunds.reduce((sum, r) => sum + r.amount_paise, 0),
    [refunds],
  );
  const netPaidPaise = order ? Math.max(order.captured_paise - totalRefundedPaise, 0) : 0;

  const canSelfCancel = useMemo(() => {
    if (!order) return false;
    const preAccept =
      order.status === 'awaiting_shops' &&
      subOrders.every((s) => s.status === 'pending_shop' || s.status === 'rejected');
    const escapeHatch =
      order.status === 'preparing' &&
      order.driver_id === null &&
      isPast(order.driver_escape_hatch_at, nowMs);
    return preAccept || escapeHatch;
  }, [order, subOrders, nowMs]);

  const isEscapeHatchWindow = useMemo(() => {
    if (!order) return false;
    return (
      order.status === 'preparing' &&
      order.driver_id === null &&
      isPast(order.driver_escape_hatch_at, nowMs)
    );
  }, [order, nowMs]);

  const canFileDispute = useMemo(() => {
    if (!order || order.status !== 'delivered' || !order.delivered_at || dispute) return false;
    const deadlineMs = new Date(order.delivered_at).getTime() + 2 * 60 * 60 * 1000;
    return nowMs <= deadlineMs;
  }, [order, dispute, nowMs]);

  const handleCancelOrder = async () => {
    if (!order) return;
    setCancelling(true);
    try {
      const { error } = await supabase.rpc('customer_cancel_order', {
        p_order_id: order.id,
        p_request_id: newRequestId(),
      });
      if (error) {
        Alert.alert('Cannot Cancel', parseRpcError(error).message);
      } else {
        await triggerOutboxAndTimeouts();
      }
      await loadOrder();
    } finally {
      setCancelling(false);
    }
  };

  const openDisputeModal = () => {
    const initial: typeof disputeLines = {};
    for (const item of items) {
      if ((item.delivered_qty ?? 0) > 0) {
        initial[item.id] = {
          selected: false,
          issueType: 'missing',
          qty: 1,
        };
      }
    }
    setDisputeLines(initial);
    setDisputeNote('');
    setUploadedPaths([]);
    setDisputeModalOpen(true);
  };

  const handlePickAndUploadPhoto = async () => {
    const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!perm.granted) {
      Alert.alert('Permission Required', 'Allow photo access to upload issue proof.');
      return;
    }

    const picked = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ['images'],
      quality: 0.7,
    });
    if (picked.canceled || !picked.assets?.[0]) return;

    setUploadingPhoto(true);
    try {
      const asset = picked.assets[0];
      const ext = asset.uri.split('.').pop()?.toLowerCase() ?? 'jpg';
      const path = `${customerId}/${orderId}/${Date.now()}.${ext === 'png' ? 'png' : 'jpg'}`;
      const res = await fetch(asset.uri);
      const buffer = await res.arrayBuffer();

      const { error } = await supabase.storage
        .from('dispute-evidence')
        .upload(path, buffer, {
          contentType: ext === 'png' ? 'image/png' : 'image/jpeg',
          upsert: false,
        });

      if (error) {
        Alert.alert('Upload Failed', error.message);
        return;
      }
      setUploadedPaths((prev) => [...prev, path]);
    } finally {
      setUploadingPhoto(false);
    }
  };

  const handleSubmitDispute = async () => {
    const selected = Object.entries(disputeLines)
      .filter(([, v]) => v.selected)
      .map(([orderItemId, v]) => ({
        order_item_id: orderItemId,
        issue_type: v.issueType,
        disputed_qty: v.qty,
      }));

    if (selected.length === 0) {
      Alert.alert('Select Items', 'Select at least one delivered item to dispute.');
      return;
    }
    const needsPhoto = selected.some((s) => s.issue_type === 'damaged' || s.issue_type === 'wrong_item');
    if (needsPhoto && uploadedPaths.length === 0) {
      Alert.alert('Photo Required', 'Upload at least one photo for damaged or wrong item claims.');
      return;
    }

    setSubmittingDispute(true);
    try {
      const { error } = await supabase.rpc('submit_order_dispute', {
        p_order_id: orderId,
        p_items: selected,
        p_note: disputeNote,
        p_photo_paths: uploadedPaths,
        p_request_id: newRequestId(),
      });
      if (error) {
        Alert.alert('Dispute Error', parseRpcError(error).message);
      } else {
        setDisputeModalOpen(false);
        await triggerOutboxAndTimeouts();
        await loadOrder();
      }
    } finally {
      setSubmittingDispute(false);
    }
  };

  if (loading || !order) {
    return (
      <View style={styles.center}>
        <ActivityIndicator size="large" color="#0F766E" />
      </View>
    );
  }

  const isTerminal = ['delivered', 'cancelled', 'delivery_failed', 'payment_failed'].includes(order.status);

  return (
    <View style={styles.root}>
      <View style={styles.topBar}>
        <TouchableOpacity onPress={onBack}>
          <Text style={styles.backLink}>← All Orders</Text>
        </TouchableOpacity>
        <StatusPill status={order.status} />
      </View>

      <ScrollView
        contentContainerStyle={styles.scroll}
        refreshControl={
          <RefreshControl
            refreshing={refreshing}
            onRefresh={() => {
              setRefreshing(true);
              loadOrder();
            }}
          />
        }
      >
        {/* Order Header Card */}
        <View style={styles.card}>
          <Text style={styles.orderId}>Order #{order.id.slice(0, 8)}</Text>
          <Text style={styles.metaText}>
            Placed {formatTimeShort(order.created_at)} · {order.delivery_neighborhood}
          </Text>
          {order.failure_reason && (
            <Text style={styles.failText}>Reason: {humanizeReason(order.failure_reason)}</Text>
          )}
          {order.status === 'preparing' && order.driver_id === null && order.driver_assign_deadline_at && (
            <View style={{ marginTop: 8, gap: 6 }}>
              <Text style={styles.infoText}>
                {isEscapeHatchWindow
                  ? 'Still searching for a driver — you may cancel for a full refund.'
                  : 'Searching for a driver to collect from participating shops...'}
              </Text>
              <CountdownBadge
                deadlineIso={order.driver_assign_deadline_at}
                prefix="Dispatch timeout in"
                onExpire={() => triggerOutboxAndTimeouts().then(loadOrder)}
              />
            </View>
          )}
          {order.status === 'driver_assigned' && !order.driver_id && (
            <Text style={styles.infoText}>Driver unassigned, finding a new driver...</Text>
          )}
          {order.driver_first_name && !isTerminal && (
            <View style={styles.driverBanner}>
              <Text style={styles.driverName}>Driver: {order.driver_first_name}</Text>
              {order.driver_contact_phone && (
                <Text style={styles.driverSub}>Contact: {order.driver_contact_phone}</Text>
              )}
              {order.driver_milestone && (
                <Text style={styles.driverSub}>Status: {humanizeReason(order.driver_milestone)}</Text>
              )}
            </View>
          )}
          {order.status === 'out_for_delivery' && deliveryPin && (
            <View style={styles.pinBox}>
              <Text style={styles.pinLabel}>Your 4-Digit Delivery PIN (Share at door after checking items)</Text>
              <Text style={styles.pinCode}>{deliveryPin}</Text>
            </View>
          )}
          {canSelfCancel && (
            <TouchableOpacity
              style={styles.cancelBtn}
              disabled={cancelling}
              onPress={handleCancelOrder}
            >
              <Text style={styles.cancelBtnText}>
                {cancelling
                  ? 'Cancelling...'
                  : isEscapeHatchWindow
                    ? 'Cancel Order for Full Refund'
                    : 'Cancel Entire Order (Full Refund)'}
              </Text>
            </TouchableOpacity>
          )}
        </View>

        {/* Per-Shop Fulfillment Cards */}
        {subOrders.map((sub) => {
          const shop = shops.get(sub.shop_id);
          const subItems = items.filter((i) => i.sub_order_id === sub.id);
          const isDelayed =
            sub.status === 'accepted' && isPast(sub.prep_target_at, nowMs);

          return (
            <View key={sub.id} style={styles.card}>
              <View style={styles.rowBetween}>
                <Text style={styles.sectionTitle}>{shop?.name ?? 'Shop'}</Text>
                <View style={styles.badgesRow}>
                  {isDelayed && <StatusPill status="delayed" label="DELAYED" />}
                  <StatusPill status={sub.status} />
                </View>
              </View>

              {sub.status === 'pending_shop' && sub.accept_deadline_at && (
                <CountdownBadge
                  deadlineIso={sub.accept_deadline_at}
                  prefix="Shop SLA"
                  onExpire={() => triggerOutboxAndTimeouts().then(loadOrder)}
                />
              )}
              {sub.failure_reason && (
                <Text style={styles.failText}>Outcome: {humanizeReason(sub.failure_reason)}</Text>
              )}

              {subItems.map((item) => (
                <View key={item.id} style={styles.itemBlock}>
                  <View style={styles.rowBetween}>
                    <Text style={styles.itemName}>{item.item_name}</Text>
                    <Text style={styles.itemPrice}>{formatInr(item.unit_price_at_checkout)} / unit</Text>
                  </View>
                  <Text style={styles.qtyLine}>
                    Ordered: {item.ordered_qty} · Accepted: {item.accepted_qty ?? 'Pending'} · Handed over:{' '}
                    {item.handed_over_qty ?? (sub.status === 'rejected' || sub.status === 'cancelled' ? 0 : '—')} ·
                    Delivered:{' '}
                    {item.delivered_qty ?? (sub.status === 'rejected' || sub.status === 'cancelled' ? 0 : '—')}
                  </Text>
                  {item.delivery_issue_reason && (
                    <Text style={styles.failText}>
                      Transit note: {humanizeReason(item.delivery_issue_reason)}
                    </Text>
                  )}
                </View>
              ))}
            </View>
          );
        })}

        {/* Financial & Refund Breakdown */}
        <View style={styles.card}>
          <Text style={styles.sectionTitle}>Payment & Refund Breakdown</Text>
          <View style={styles.finRow}>
            <Text style={styles.finLabel}>Original Captured</Text>
            <Text style={styles.finVal}>{formatInr(order.captured_paise)}</Text>
          </View>
          <View style={styles.finRow}>
            <Text style={styles.finLabel}>Delivery Fee</Text>
            <Text style={styles.finVal}>
              {order.delivery_fee_refunded ? 'Refunded (₹0 charged)' : formatInr(order.delivery_fee_paise)}
            </Text>
          </View>

          {refunds.map((r) => (
            <View key={r.id} style={styles.refundEntry}>
              <View style={styles.rowBetween}>
                <Text style={styles.refundAmt}>Refund -{formatInr(r.amount_paise)}</Text>
                <StatusPill
                  status={r.provider_status}
                  label={
                    r.provider_status === 'processed'
                      ? 'REFUNDED'
                      : r.provider_status === 'pending'
                        ? 'REFUND PROCESSING'
                        : 'MANUAL REVIEW'
                  }
                />
              </View>
              <Text style={styles.metaText}>{humanizeReason(r.reason)}</Text>
              {r.razorpay_refund_id && (
                <Text style={styles.refId}>Razorpay Ref: {r.razorpay_refund_id}</Text>
              )}
            </View>
          ))}

          <View style={[styles.finRow, styles.netRow]}>
            <Text style={styles.netLabel}>Current Net Paid</Text>
            <Text style={styles.netVal}>{formatInr(netPaidPaise)}</Text>
          </View>
        </View>

        {/* Post-Delivery 2-Hour Dispute Card */}
        {dispute && (
          <View style={styles.card}>
            <View style={styles.rowBetween}>
              <Text style={styles.sectionTitle}>Post-Delivery Issue Report</Text>
              <StatusPill status={dispute.status} />
            </View>
            <Text style={styles.metaText}>Note: {dispute.customer_note || '—'}</Text>
            {dispute.reviewer_note && (
              <Text style={styles.metaText}>Resolution: {dispute.reviewer_note}</Text>
            )}
            {dispute.refund_amount_paise > 0 && (
              <Text style={styles.infoText}>
                Approved refund: {formatInr(dispute.refund_amount_paise)}
              </Text>
            )}
          </View>
        )}

        {canFileDispute && (
          <TouchableOpacity style={styles.disputeBtn} onPress={openDisputeModal}>
            <Text style={styles.disputeBtnText}>Report Issue with Delivered Items (2-hr window)</Text>
          </TouchableOpacity>
        )}
      </ScrollView>

      {/* Consolidated Post-Delivery Dispute Modal */}
      <Modal
        visible={disputeModalOpen}
        animationType="slide"
        onRequestClose={() => setDisputeModalOpen(false)}
      >
        <View style={styles.modalRoot}>
          <View style={styles.topBar}>
            <Text style={styles.sectionTitle}>Report Delivered Order Issue</Text>
            <TouchableOpacity onPress={() => setDisputeModalOpen(false)}>
              <Text style={styles.backLink}>Close</Text>
            </TouchableOpacity>
          </View>

          <ScrollView contentContainerStyle={styles.scroll}>
            {items
              .filter((i) => (i.delivered_qty ?? 0) > 0)
              .map((item) => {
                const state = disputeLines[item.id];
                if (!state) return null;
                return (
                  <View key={item.id} style={styles.card}>
                    <TouchableOpacity
                      style={styles.rowBetween}
                      onPress={() =>
                        setDisputeLines((prev) => ({
                          ...prev,
                          [item.id]: { ...prev[item.id], selected: !prev[item.id].selected },
                        }))
                      }
                    >
                      <Text style={styles.itemName}>
                        {state.selected ? '☑ ' : '☐ '}
                        {item.item_name} (Delivered: {item.delivered_qty})
                      </Text>
                    </TouchableOpacity>

                    {state.selected && (
                      <View style={{ marginTop: 10, gap: 8 }}>
                        <View style={styles.badgesRow}>
                          {(['missing', 'damaged', 'wrong_item'] as const).map((t) => (
                            <TouchableOpacity
                              key={t}
                              style={[
                                styles.typeChip,
                                state.issueType === t && styles.typeChipActive,
                              ]}
                              onPress={() =>
                                setDisputeLines((prev) => ({
                                  ...prev,
                                  [item.id]: { ...prev[item.id], issueType: t },
                                }))
                              }
                            >
                              <Text
                                style={[
                                  styles.typeChipText,
                                  state.issueType === t && styles.typeChipTextActive,
                                ]}
                              >
                                {humanizeReason(t)}
                              </Text>
                            </TouchableOpacity>
                          ))}
                        </View>
                        <View style={styles.qtyControl}>
                          <Text style={styles.metaText}>Disputed Qty:</Text>
                          <TouchableOpacity
                            style={styles.smallBtn}
                            onPress={() =>
                              setDisputeLines((prev) => ({
                                ...prev,
                                [item.id]: { ...prev[item.id], qty: Math.max(1, prev[item.id].qty - 1) },
                              }))
                            }
                          >
                            <Text style={styles.smallBtnText}>-</Text>
                          </TouchableOpacity>
                          <Text style={styles.itemName}>{state.qty}</Text>
                          <TouchableOpacity
                            style={styles.smallBtn}
                            onPress={() =>
                              setDisputeLines((prev) => ({
                                ...prev,
                                [item.id]: {
                                  ...prev[item.id],
                                  qty: Math.min(item.delivered_qty ?? 1, prev[item.id].qty + 1),
                                },
                              }))
                            }
                          >
                            <Text style={styles.smallBtnText}>+</Text>
                          </TouchableOpacity>
                        </View>
                      </View>
                    )}
                  </View>
                );
              })}

            <View style={styles.card}>
              <Text style={styles.itemName}>Issue Note</Text>
              <TextInput
                style={styles.noteInput}
                multiline
                placeholder="Describe what happened..."
                value={disputeNote}
                onChangeText={setDisputeNote}
              />

              <TouchableOpacity
                style={styles.uploadBtn}
                disabled={uploadingPhoto}
                onPress={handlePickAndUploadPhoto}
              >
                <Text style={styles.uploadBtnText}>
                  {uploadingPhoto
                    ? 'Uploading Photo...'
                    : `Attach Photo Proof (${uploadedPaths.length} uploaded)`}
                </Text>
              </TouchableOpacity>
              <Text style={styles.metaText}>
                Photo proof is mandatory for Damaged or Wrong Item claims.
              </Text>
            </View>

            <TouchableOpacity
              style={[styles.disputeBtn, submittingDispute && { opacity: 0.5 }]}
              disabled={submittingDispute}
              onPress={handleSubmitDispute}
            >
              <Text style={styles.disputeBtnText}>
                {submittingDispute ? 'Submitting...' : 'Submit Claim'}
              </Text>
            </TouchableOpacity>
          </ScrollView>
        </View>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#F8FAFC' },
  modalRoot: { flex: 1, backgroundColor: '#F8FAFC' },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  topBar: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: 16,
    paddingVertical: 12,
    backgroundColor: '#FFFFFF',
    borderBottomWidth: 1,
    borderBottomColor: '#E2E8F0',
  },
  backLink: { color: '#0F766E', fontWeight: '700', fontSize: 15 },
  scroll: { padding: 12, paddingBottom: 36, gap: 12 },
  card: { backgroundColor: '#FFFFFF', borderRadius: 12, padding: 14, borderWidth: 1, borderColor: '#E2E8F0', gap: 6 },
  orderId: { fontSize: 17, fontWeight: '800', color: '#0F172A' },
  sectionTitle: { fontSize: 15, fontWeight: '800', color: '#0F172A' },
  metaText: { fontSize: 12, color: '#64748B' },
  infoText: { fontSize: 13, color: '#0F766E', fontWeight: '600' },
  failText: { fontSize: 12, color: '#B91C1C', fontWeight: '600' },
  rowBetween: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8 },
  badgesRow: { flexDirection: 'row', gap: 6, flexWrap: 'wrap' },
  driverBanner: { backgroundColor: '#ECFEFF', padding: 10, borderRadius: 8, marginTop: 6, gap: 2 },
  driverName: { fontSize: 14, fontWeight: '700', color: '#155E75' },
  driverSub: { fontSize: 12, color: '#0E7490' },
  pinBox: { backgroundColor: '#F5F3FF', borderRadius: 10, padding: 12, alignItems: 'center', marginTop: 8, borderWidth: 1, borderColor: '#C4B5FD' },
  pinLabel: { fontSize: 11, fontWeight: '700', color: '#5B21B6', textAlign: 'center' },
  pinCode: { fontSize: 28, fontWeight: '900', color: '#4C1D95', letterSpacing: 6, marginTop: 4 },
  cancelBtn: { backgroundColor: '#FEE2E2', paddingVertical: 10, borderRadius: 8, alignItems: 'center', marginTop: 8 },
  cancelBtnText: { color: '#991B1B', fontWeight: '700', fontSize: 13 },
  itemBlock: { paddingTop: 8, borderTopWidth: 1, borderTopColor: '#F1F5F9', gap: 2 },
  itemName: { fontSize: 14, fontWeight: '700', color: '#0F172A' },
  itemPrice: { fontSize: 12, color: '#475569' },
  qtyLine: { fontSize: 12, color: '#334155' },
  finRow: { flexDirection: 'row', justifyContent: 'space-between', paddingVertical: 3 },
  finLabel: { fontSize: 13, color: '#475569' },
  finVal: { fontSize: 13, fontWeight: '700', color: '#0F172A' },
  refundEntry: { backgroundColor: '#F8FAFC', padding: 10, borderRadius: 8, marginTop: 4, gap: 3 },
  refundAmt: { fontSize: 13, fontWeight: '700', color: '#166534' },
  refId: { fontSize: 11, color: '#475569' },
  netRow: { borderTopWidth: 1, borderTopColor: '#E2E8F0', paddingTop: 8, marginTop: 6 },
  netLabel: { fontSize: 15, fontWeight: '800', color: '#0F172A' },
  netVal: { fontSize: 16, fontWeight: '900', color: '#0F766E' },
  disputeBtn: { backgroundColor: '#0F766E', borderRadius: 10, paddingVertical: 13, alignItems: 'center' },
  disputeBtnText: { color: '#FFFFFF', fontWeight: '700', fontSize: 14 },
  typeChip: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 8, backgroundColor: '#F1F5F9' },
  typeChipActive: { backgroundColor: '#0F766E' },
  typeChipText: { fontSize: 12, fontWeight: '600', color: '#334155' },
  typeChipTextActive: { color: '#FFFFFF' },
  qtyControl: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  smallBtn: { width: 28, height: 28, borderRadius: 6, backgroundColor: '#0F766E', alignItems: 'center', justifyContent: 'center' },
  smallBtnText: { color: '#FFFFFF', fontWeight: '800', fontSize: 15 },
  noteInput: {
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 8,
    padding: 10,
    minHeight: 70,
    textAlignVertical: 'top',
    marginTop: 6,
  },
  uploadBtn: { backgroundColor: '#E0F2FE', paddingVertical: 10, borderRadius: 8, alignItems: 'center', marginTop: 8 },
  uploadBtnText: { color: '#0369A1', fontWeight: '700', fontSize: 13 },
});
