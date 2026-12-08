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
import { formatInr, humanizeReason, isPast } from '../../lib/format';
import { newRequestId, supabase, triggerOutboxAndTimeouts } from '../../lib/supabase';
import {
  DriverJob,
  DriverManifestItem,
  DriverPickupStop,
  OrderCustomerContact,
} from '../../types/domain';

interface Props {
  job: DriverJob;
  onRefresh: () => void;
}

const TRANSIT_REASONS = ['damaged_in_transit', 'lost_in_transit', 'wrong_item_delivered'] as const;

export function DriverActiveScreen({ job, onRefresh }: Props) {
  const [stops, setStops] = useState<DriverPickupStop[]>([]);
  const [items, setItems] = useState<DriverManifestItem[]>([]);
  const [shopPhones, setShopPhones] = useState<Map<string, string>>(new Map());
  const [customerContact, setCustomerContact] = useState<OrderCustomerContact | null>(null);
  const [pickupPins, setPickupPins] = useState<Record<string, string>>({});
  const [deliveryPin, setDeliveryPin] = useState('');
  const [deliveredDrafts, setDeliveredDrafts] = useState<
    Record<string, { qty: number; reason: (typeof TRANSIT_REASONS)[number] }>
  >({});
  const [loading, setLoading] = useState(true);
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(Date.now());

  // Dispute / Mismatch / Unassign / Emergency prompt state
  const [noteModal, setNoteModal] = useState<{
    mode: 'flag_mismatch' | 'abort_dispute' | 'unassign' | 'emergency';
    targetId: string;
    title: string;
  } | null>(null);
  const [noteText, setNoteText] = useState('');

  const loadActive = useCallback(async () => {
    const [stopsRes, itemsRes, contactRes] = await Promise.all([
      supabase
        .from('driver_pickup_stops')
        .select('*')
        .eq('order_id', job.order_id)
        .order('shop_name'),
      supabase
        .from('driver_manifest_items')
        .select('*')
        .eq('order_id', job.order_id)
        .order('item_name'),
      supabase
        .from('order_customer_contacts')
        .select('*')
        .eq('order_id', job.order_id)
        .maybeSingle(),
    ]);

    const stopRows = (stopsRes.data ?? []) as DriverPickupStop[];
    const itemRows = (itemsRes.data ?? []) as DriverManifestItem[];
    setStops(stopRows);
    setItems(itemRows);
    setCustomerContact((contactRes.data as OrderCustomerContact) ?? null);

    if (stopRows.length > 0 && job.status === 'driver_assigned') {
      const { data: phoneRows } = await supabase
        .from('shop_contacts')
        .select('shop_id, phone')
        .in('shop_id', stopRows.map((s) => s.shop_id));
      const pmap = new Map<string, string>();
      for (const r of (phoneRows ?? []) as Array<{ shop_id: string; phone: string }>) {
        pmap.set(r.shop_id, r.phone);
      }
      setShopPhones(pmap);
    }

    setDeliveredDrafts((prev) => {
      const next: typeof prev = {};
      for (const i of itemRows) {
        const maxQ = i.handed_over_qty ?? i.packed_qty ?? i.accepted_qty ?? 0;
        next[i.order_item_id] = prev[i.order_item_id] ?? {
          qty: maxQ,
          reason: 'damaged_in_transit',
        };
      }
      return next;
    });

    setLoading(false);
  }, [job.order_id, job.status]);

  useEffect(() => {
    loadActive();
    const timer = setInterval(() => setNowMs(Date.now()), 5000);
    const channel = supabase
      .channel(`driver-active-${job.order_id}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'driver_jobs', filter: `order_id=eq.${job.order_id}` }, () => onRefresh())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'driver_pickup_stops', filter: `order_id=eq.${job.order_id}` }, () => loadActive())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'driver_manifest_items', filter: `order_id=eq.${job.order_id}` }, () => loadActive())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'order_customer_contacts', filter: `order_id=eq.${job.order_id}` }, () => loadActive())
      .subscribe();

    return () => {
      clearInterval(timer);
      supabase.removeChannel(channel);
    };
  }, [loadActive, onRefresh, job.order_id]);

  const anyHandedOver = useMemo(
    () => stops.some((s) => s.sub_order_status === 'handed_over'),
    [stops],
  );

  const runRpc = async (key: string, fnName: string, params: Record<string, unknown>, triggerOutbox = false) => {
    setBusyKey(key);
    try {
      const { error } = await supabase.rpc(fnName, params);
      if (error) {
        Alert.alert('Action Rejected', parseRpcError(error).message);
      } else if (triggerOutbox) {
        await triggerOutboxAndTimeouts();
      }
      await loadActive();
      onRefresh();
    } finally {
      setBusyKey(null);
    }
  };

  const handleSubmitNoteModal = async () => {
    if (!noteModal) return;
    const modal = noteModal;
    setNoteModal(null);

    if (modal.mode === 'flag_mismatch') {
      await runRpc('mismatch', 'driver_flag_handoff_mismatch', {
        p_sub_order_id: modal.targetId,
        p_note: noteText.trim() || 'Count mismatch at pickup',
        p_request_id: newRequestId(),
      });
    } else if (modal.mode === 'abort_dispute') {
      if (!noteText.trim()) {
        Alert.alert('Note Required', 'Please provide a dispute note before aborting pickup.');
        return;
      }
      await runRpc(
        'abort',
        'driver_abort_handoff_dispute',
        {
          p_sub_order_id: modal.targetId,
          p_note: noteText.trim(),
          p_request_id: newRequestId(),
        },
        true,
      );
    } else if (modal.mode === 'unassign') {
      await runRpc('unassign', 'driver_unassign_pre_pickup', {
        p_order_id: modal.targetId,
        p_reason: noteText.trim() || 'driver_released_job',
        p_request_id: newRequestId(),
      });
    } else if (modal.mode === 'emergency') {
      await runRpc(
        'emergency',
        'driver_report_mid_route_emergency',
        {
          p_order_id: modal.targetId,
          p_reason: noteText.trim() || 'driver_emergency',
          p_request_id: newRequestId(),
        },
        true,
      );
    }
    setNoteText('');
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
            refreshing={false}
            onRefresh={() => {
              loadActive();
              onRefresh();
            }}
          />
        }
      >
        <View style={styles.card}>
          <View style={styles.rowBetween}>
            <Text style={styles.title}>Active Job #{job.order_id.slice(0, 8)}</Text>
            <StatusPill status={job.status} />
          </View>
          <Text style={styles.meta}>
            Area: {job.delivery_neighborhood} · Delivery Fee: {formatInr(job.delivery_fee_paise)}
          </Text>
          {job.status === 'driver_assigned' && (
            <Text style={styles.hintText}>
              Customer address and phone remain hidden until all participating shops are handed over.
            </Text>
          )}
        </View>

        {job.status === 'driver_assigned' &&
          stops.map((stop) => {
            const stopItems = items.filter((i) => i.sub_order_id === stop.sub_order_id);
            const shopPhone = shopPhones.get(stop.shop_id);
            const arrivedMs = stop.arrived_at ? new Date(stop.arrived_at).getTime() : null;
            const unavailableDeadlineIso = arrivedMs ? new Date(arrivedMs + 10 * 60 * 1000).toISOString() : null;
            const canReportUnavailable = Boolean(unavailableDeadlineIso && isPast(unavailableDeadlineIso, nowMs));

            return (
              <View key={stop.sub_order_id} style={styles.card}>
                <View style={styles.rowBetween}>
                  <View style={{ flex: 1 }}>
                    <Text style={styles.stopTitle}>{stop.shop_name}</Text>
                    <Text style={styles.meta}>{stop.shop_address}</Text>
                    {shopPhone && <Text style={styles.phoneText}>Shop Phone: {shopPhone}</Text>}
                  </View>
                  <StatusPill status={stop.sub_order_status} />
                </View>

                <View style={styles.itemList}>
                  {stopItems.map((i) => (
                    <Text key={i.order_item_id} style={styles.itemLine}>
                      • {i.item_name} — Qty: {i.packed_qty ?? i.accepted_qty ?? 0}
                    </Text>
                  ))}
                </View>

                {stop.sub_order_status !== 'handed_over' && (() => {
                  const hasArrived = Boolean(stop.arrived_at);
                  const canEditPin = hasArrived && busyKey === null;
                  return (
                    <View style={{ gap: 8, marginTop: 4 }}>
                      {!hasArrived ? (
                        <TouchableOpacity
                          style={styles.secondaryBtn}
                          disabled={busyKey !== null}
                          onPress={() =>
                            runRpc(`arr-${stop.sub_order_id}`, 'driver_arrive_at_shop', {
                              p_sub_order_id: stop.sub_order_id,
                              p_request_id: newRequestId(),
                            })
                          }
                        >
                          <Text style={styles.secondaryBtnText}>Arrived at Shop</Text>
                        </TouchableOpacity>
                      ) : (
                        <View style={{ gap: 6 }}>
                          <View style={styles.arrivedCompletedBadge}>
                            <Text style={styles.arrivedCompletedText}>✓ Arrived at Shop</Text>
                          </View>
                          {unavailableDeadlineIso && (
                            <CountdownBadge
                              deadlineIso={unavailableDeadlineIso}
                              prefix="Unavailable report unlocks in"
                              expiredLabel="Shop Unavailable button unlocked"
                            />
                          )}
                        </View>
                      )}

                      {stop.sub_order_status === 'ready_for_pickup' && (
                        <View style={styles.pinEntryCard}>
                          <Text style={styles.pinLabel}>
                            Enter 4-Digit Shop Pickup PIN (Manifest v{stop.manifest_version})
                          </Text>
                          {!hasArrived && (
                            <Text style={styles.pinGateHint}>
                              Tap &quot;Arrived at Shop&quot; above first to unlock PIN handoff.
                            </Text>
                          )}
                          <View style={styles.pinRow}>
                            <TextInput
                              style={[styles.pinInput, !hasArrived && styles.pinInputDisabled]}
                              value={pickupPins[stop.sub_order_id] ?? ''}
                              onChangeText={(t) =>
                                setPickupPins((prev) => ({ ...prev, [stop.sub_order_id]: t }))
                              }
                              editable={canEditPin}
                              keyboardType="number-pad"
                              maxLength={4}
                              textAlign="center"
                              placeholder="• • • •"
                              placeholderTextColor="#94A3B8"
                            />
                            <TouchableOpacity
                              style={[styles.primaryBtn, !hasArrived && styles.primaryBtnDisabled]}
                              disabled={!hasArrived || busyKey !== null}
                              onPress={() =>
                                runRpc(`pin-${stop.sub_order_id}`, 'driver_confirm_pickup_pin', {
                                  p_sub_order_id: stop.sub_order_id,
                                  p_pickup_pin: pickupPins[stop.sub_order_id] ?? '',
                                  p_expected_manifest_version: stop.manifest_version,
                                  p_request_id: newRequestId(),
                                })
                              }
                            >
                              <Text
                                style={[
                                  styles.primaryBtnText,
                                  !hasArrived && styles.primaryBtnTextDisabled,
                                ]}
                              >
                                Confirm Handoff
                              </Text>
                            </TouchableOpacity>
                          </View>

                          <View style={styles.rowGap}>
                            <TouchableOpacity
                              style={styles.warnBtn}
                              onPress={() => {
                                setNoteText('');
                                setNoteModal({
                                  mode: 'flag_mismatch',
                                  targetId: stop.sub_order_id,
                                  title: `Flag Mismatch at ${stop.shop_name}`,
                                });
                              }}
                            >
                              <Text style={styles.warnBtnText}>Flag Mismatch</Text>
                            </TouchableOpacity>
                            <TouchableOpacity
                              style={styles.dangerBtn}
                              onPress={() => {
                                setNoteText('');
                                setNoteModal({
                                  mode: 'abort_dispute',
                                  targetId: stop.sub_order_id,
                                  title: `Abort Pickup Dispute (${stop.shop_name})`,
                                });
                              }}
                            >
                              <Text style={styles.dangerBtnText}>Abort: Handoff Dispute</Text>
                            </TouchableOpacity>
                          </View>
                        </View>
                      )}

                      {canReportUnavailable && (
                        <TouchableOpacity
                          style={styles.dangerBtn}
                          disabled={busyKey !== null}
                          onPress={() =>
                            runRpc(
                              `unavail-${stop.sub_order_id}`,
                              'driver_report_shop_unavailable',
                              { p_sub_order_id: stop.sub_order_id, p_request_id: newRequestId() },
                              true,
                            )
                          }
                        >
                          <Text style={styles.dangerBtnText}>Report Shop Closed / Unavailable</Text>
                        </TouchableOpacity>
                      )}
                    </View>
                  );
                })()}
              </View>
            );
          })}

        {job.status === 'out_for_delivery' && (
          <>
            {customerContact && (
              <View style={styles.contactCard}>
                <Text style={styles.stopTitle}>Deliver To: {customerContact.customer_first_name}</Text>
                <Text style={styles.addressText}>{customerContact.delivery_address}</Text>
                <Text style={styles.phoneText}>Customer Phone: {customerContact.customer_phone}</Text>

                {!job.arrived_at_customer ? (
                  <TouchableOpacity
                    style={[styles.secondaryBtn, { marginTop: 8 }]}
                    disabled={busyKey !== null}
                    onPress={() =>
                      runRpc('arr-cust', 'driver_arrive_at_customer', {
                        p_order_id: job.order_id,
                        p_request_id: newRequestId(),
                      })
                    }
                  >
                    <Text style={styles.secondaryBtnText}>Arrived at Customer</Text>
                  </TouchableOpacity>
                ) : (
                  <View style={{ marginTop: 6, gap: 6 }}>
                    <Text style={styles.arrivedTag}>Arrived at customer door</Text>
                    {job.customer_wait_deadline_at && (
                      <CountdownBadge
                        deadlineIso={job.customer_wait_deadline_at}
                        prefix="Unreachable/Invalid unlock"
                        expiredLabel="10-min wait complete — unreachable/invalid unlocked"
                      />
                    )}
                  </View>
                )}
              </View>
            )}

            <View style={styles.card}>
              <Text style={styles.stopTitle}>Verify Delivered Items & Customer PIN</Text>
              {stops.map((stop) => {
                const stopItems = items.filter((i) => i.sub_order_id === stop.sub_order_id);
                return (
                  <View key={stop.sub_order_id} style={styles.bagGroup}>
                    <Text style={styles.bagTitle}>Bag: {stop.shop_name}</Text>
                    {stopItems.map((item) => {
                      const maxQty = item.handed_over_qty ?? 0;
                      const draft = deliveredDrafts[item.order_item_id] ?? {
                        qty: maxQty,
                        reason: 'damaged_in_transit' as const,
                      };
                      const reduced = draft.qty < maxQty;

                      return (
                        <View key={item.order_item_id} style={styles.delivItemBox}>
                          <View style={styles.rowBetween}>
                            <Text style={[styles.itemLine, { flex: 1, fontWeight: '700' }]}>
                              {item.item_name} (Handed over: {maxQty})
                            </Text>
                            <View style={styles.qtyGroup}>
                              <TouchableOpacity
                                style={styles.qtyBtn}
                                onPress={() =>
                                  setDeliveredDrafts((prev) => ({
                                    ...prev,
                                    [item.order_item_id]: { ...draft, qty: Math.max(0, draft.qty - 1) },
                                  }))
                                }
                              >
                                <Text style={styles.qtyBtnText}>-</Text>
                              </TouchableOpacity>
                              <Text style={styles.qtyVal}>{draft.qty}</Text>
                              <TouchableOpacity
                                style={[styles.qtyBtn, draft.qty >= maxQty && { opacity: 0.35 }]}
                                disabled={draft.qty >= maxQty}
                                onPress={() =>
                                  setDeliveredDrafts((prev) => ({
                                    ...prev,
                                    [item.order_item_id]: { ...draft, qty: Math.min(maxQty, draft.qty + 1) },
                                  }))
                                }
                              >
                                <Text style={styles.qtyBtnText}>+</Text>
                              </TouchableOpacity>
                            </View>
                          </View>

                          {reduced && (
                            <View style={styles.rowGap}>
                              {TRANSIT_REASONS.map((r) => (
                                <TouchableOpacity
                                  key={r}
                                  style={[styles.reasonChip, draft.reason === r && styles.reasonChipActive]}
                                  onPress={() =>
                                    setDeliveredDrafts((prev) => ({
                                      ...prev,
                                      [item.order_item_id]: { ...draft, reason: r },
                                    }))
                                  }
                                >
                                  <Text
                                    style={[
                                      styles.reasonChipText,
                                      draft.reason === r && { color: '#FFFFFF' },
                                    ]}
                                  >
                                    {humanizeReason(r)}
                                  </Text>
                                </TouchableOpacity>
                              ))}
                            </View>
                          )}
                        </View>
                      );
                    })}
                  </View>
                );
              })}

              <Text style={styles.pinLabel}>Customer 4-Digit Delivery PIN</Text>
              <View style={styles.pinRow}>
                <TextInput
                  style={styles.pinInput}
                  value={deliveryPin}
                  onChangeText={setDeliveryPin}
                  keyboardType="number-pad"
                  maxLength={4}
                  textAlign="center"
                  placeholder="• • • •"
                  placeholderTextColor="#94A3B8"
                />
                <TouchableOpacity
                  style={styles.primaryBtn}
                  disabled={busyKey !== null}
                  onPress={() => {
                    const payload = items.map((i) => {
                      const d = deliveredDrafts[i.order_item_id];
                      const maxQ = i.handed_over_qty ?? 0;
                      const qty = d ? d.qty : maxQ;
                      return {
                        order_item_id: i.order_item_id,
                        delivered_qty: qty,
                        issue_reason: qty < maxQ ? (d?.reason ?? 'damaged_in_transit') : null,
                      };
                    });
                    runRpc(
                      'deliver',
                      'driver_complete_delivery',
                      {
                        p_order_id: job.order_id,
                        p_delivery_pin: deliveryPin,
                        p_delivered_items: payload,
                        p_request_id: newRequestId(),
                      },
                      true,
                    );
                  }}
                >
                  <Text style={styles.primaryBtnText}>Complete Delivery</Text>
                </TouchableOpacity>
              </View>
            </View>

            {/* Customer Unreachable / Invalid Address / Refusal Controls */}
            <View style={styles.card}>
              <Text style={styles.stopTitle}>Door Protocol Failure Options</Text>
              <TouchableOpacity
                style={styles.dangerBtn}
                disabled={busyKey !== null}
                onPress={() =>
                  runRpc(
                    'refused',
                    'driver_fail_delivery_at_door',
                    {
                      p_order_id: job.order_id,
                      p_reason: 'customer_refused',
                      p_request_id: newRequestId(),
                    },
                    true,
                  )
                }
              >
                <Text style={styles.dangerBtnText}>Customer Refused Valid Items</Text>
              </TouchableOpacity>

              {job.customer_wait_deadline_at && isPast(job.customer_wait_deadline_at, nowMs) && (
                <View style={styles.rowGap}>
                  <TouchableOpacity
                    style={[styles.dangerBtn, { flex: 1 }]}
                    disabled={busyKey !== null}
                    onPress={() =>
                      runRpc(
                        'unreach',
                        'driver_fail_delivery_at_door',
                        {
                          p_order_id: job.order_id,
                          p_reason: 'customer_unreachable',
                          p_request_id: newRequestId(),
                        },
                        true,
                      )
                    }
                  >
                    <Text style={styles.dangerBtnText}>Customer Unreachable</Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    style={[styles.dangerBtn, { flex: 1 }]}
                    disabled={busyKey !== null}
                    onPress={() =>
                      runRpc(
                        'invalidaddr',
                        'driver_fail_delivery_at_door',
                        {
                          p_order_id: job.order_id,
                          p_reason: 'invalid_address',
                          p_request_id: newRequestId(),
                        },
                        true,
                      )
                    }
                  >
                    <Text style={styles.dangerBtnText}>Invalid Address</Text>
                  </TouchableOpacity>
                </View>
              )}
            </View>
          </>
        )}

        {/* Pre-pickup Unassign vs Mid-Route Emergency */}
        <View style={styles.card}>
          {!anyHandedOver ? (
            <TouchableOpacity
              style={styles.warnBtn}
              onPress={() => {
                setNoteText('');
                setNoteModal({
                  mode: 'unassign',
                  targetId: job.order_id,
                  title: 'Unassign / Release Job Pre-Pickup',
                });
              }}
            >
              <Text style={styles.warnBtnText}>Unassign / Release Job (Pre-Pickup)</Text>
            </TouchableOpacity>
          ) : (
            <TouchableOpacity
              style={styles.dangerBtn}
              onPress={() => {
                setNoteText('');
                setNoteModal({
                  mode: 'emergency',
                  targetId: job.order_id,
                  title: 'Report Mid-Route Emergency (Cannot Complete)',
                });
              }}
            >
              <Text style={styles.dangerBtnText}>Report Emergency / Cannot Complete</Text>
            </TouchableOpacity>
          )}
        </View>
      </ScrollView>

      <Modal
        visible={Boolean(noteModal)}
        transparent
        animationType="fade"
        onRequestClose={() => setNoteModal(null)}
      >
        <View style={styles.overlay}>
          <View style={styles.dialog}>
            <Text style={styles.stopTitle}>{noteModal?.title}</Text>
            <TextInput
              style={styles.noteInput}
              placeholder="Enter reason or note..."
              value={noteText}
              onChangeText={setNoteText}
            />
            <View style={styles.rowGap}>
              <TouchableOpacity
                style={[styles.secondaryBtn, { flex: 1 }]}
                onPress={() => setNoteModal(null)}
              >
                <Text style={styles.secondaryBtnText}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.primaryBtn, { flex: 1 }]}
                onPress={handleSubmitNoteModal}
              >
                <Text style={styles.primaryBtnText}>Submit</Text>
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
  scroll: { padding: 12, gap: 12, paddingBottom: 40 },
  card: { backgroundColor: '#FFFFFF', borderRadius: 12, padding: 14, borderWidth: 1, borderColor: '#E2E8F0', gap: 8 },
  contactCard: { backgroundColor: '#F5F3FF', borderRadius: 12, padding: 14, borderWidth: 1, borderColor: '#C4B5FD', gap: 4 },
  rowBetween: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8 },
  rowGap: { flexDirection: 'row', gap: 8, flexWrap: 'wrap', marginTop: 4 },
  title: { fontSize: 16, fontWeight: '800', color: '#0F172A' },
  stopTitle: { fontSize: 15, fontWeight: '800', color: '#0F172A' },
  meta: { fontSize: 12, color: '#64748B' },
  hintText: { fontSize: 12, color: '#0E7490', fontWeight: '600' },
  phoneText: { fontSize: 12, color: '#0F766E', fontWeight: '700', marginTop: 2 },
  addressText: { fontSize: 13, color: '#1E293B', fontWeight: '600' },
  itemList: { backgroundColor: '#F8FAFC', padding: 10, borderRadius: 8, gap: 4 },
  itemLine: { fontSize: 13, color: '#1E293B' },
  arrivedTag: { fontSize: 12, fontWeight: '700', color: '#047857' },
  arrivedCompletedBadge: {
    backgroundColor: '#DCFCE7',
    borderRadius: 8,
    paddingVertical: 9,
    paddingHorizontal: 12,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: '#86EFAC',
  },
  arrivedCompletedText: { fontSize: 13, fontWeight: '800', color: '#166534' },
  pinEntryCard: { backgroundColor: '#F8FAFC', padding: 10, borderRadius: 10, gap: 8, borderWidth: 1, borderColor: '#E2E8F0' },
  pinLabel: { fontSize: 12, fontWeight: '700', color: '#334155' },
  pinGateHint: { fontSize: 12, color: '#64748B', fontWeight: '600' },
  pinRow: { flexDirection: 'row', gap: 8, alignItems: 'center' },
  pinInput: {
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 8,
    paddingHorizontal: 10,
    paddingVertical: 10,
    fontSize: 18,
    fontWeight: '800',
    letterSpacing: 2,
    width: 128,
    textAlign: 'center',
    backgroundColor: '#FFFFFF',
    color: '#0F172A',
  },
  pinInputDisabled: {
    backgroundColor: '#E2E8F0',
    color: '#64748B',
    opacity: 0.75,
  },
  primaryBtn: { flex: 1, backgroundColor: '#0F766E', borderRadius: 8, paddingVertical: 11, paddingHorizontal: 12, alignItems: 'center' },
  primaryBtnDisabled: { backgroundColor: '#E2E8F0' },
  primaryBtnText: { color: '#FFFFFF', fontWeight: '800', fontSize: 13 },
  primaryBtnTextDisabled: { color: '#64748B' },
  secondaryBtn: { backgroundColor: '#E0F2FE', borderRadius: 8, paddingVertical: 10, alignItems: 'center' },
  secondaryBtnText: { color: '#0369A1', fontWeight: '800', fontSize: 13 },
  warnBtn: { flex: 1, backgroundColor: '#FEF3C7', borderRadius: 8, paddingVertical: 10, paddingHorizontal: 10, alignItems: 'center' },
  warnBtnText: { color: '#92400E', fontWeight: '800', fontSize: 12 },
  dangerBtn: { backgroundColor: '#FEE2E2', borderRadius: 8, paddingVertical: 10, paddingHorizontal: 10, alignItems: 'center' },
  dangerBtnText: { color: '#991B1B', fontWeight: '800', fontSize: 12 },
  bagGroup: { backgroundColor: '#F8FAFC', padding: 10, borderRadius: 8, gap: 6 },
  bagTitle: { fontSize: 13, fontWeight: '800', color: '#0F766E' },
  delivItemBox: { gap: 4, borderTopWidth: 1, borderTopColor: '#E2E8F0', paddingTop: 6 },
  qtyGroup: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  qtyBtn: { width: 28, height: 28, borderRadius: 6, backgroundColor: '#0F766E', alignItems: 'center', justifyContent: 'center' },
  qtyBtnText: { color: '#FFFFFF', fontWeight: '800', fontSize: 15 },
  qtyVal: { fontWeight: '800', fontSize: 14, minWidth: 18, textAlign: 'center' },
  reasonChip: { paddingHorizontal: 8, paddingVertical: 4, borderRadius: 6, backgroundColor: '#E2E8F0' },
  reasonChipActive: { backgroundColor: '#991B1B' },
  reasonChipText: { fontSize: 11, fontWeight: '700', color: '#334155' },
  overlay: { flex: 1, backgroundColor: 'rgba(15, 23, 42, 0.55)', justifyContent: 'center', padding: 20 },
  dialog: { backgroundColor: '#FFFFFF', borderRadius: 14, padding: 18, gap: 12 },
  noteInput: { borderWidth: 1, borderColor: '#CBD5E1', borderRadius: 8, padding: 10 },
});
