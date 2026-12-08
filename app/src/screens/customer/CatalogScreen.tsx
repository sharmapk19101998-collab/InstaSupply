import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  Modal,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import {
  RazorpaySuccessPayload,
  RazorpayWebViewModal,
} from '../../components/RazorpayWebViewModal';
import { StatusPill } from '../../components/StatusPill';
import { DELIVERY_FEE_PAISE } from '../../lib/config';
import { AppErrorInfo, parseRpcError } from '../../lib/errors';
import { formatInr, humanizeReason } from '../../lib/format';
import { newRequestId, supabase, triggerOutboxAndTimeouts } from '../../lib/supabase';
import {
  CartItemRow,
  CatalogItem,
  CustomerProfile,
  Profile,
  Shop,
} from '../../types/domain';

interface Props {
  profile: Profile;
  customerProfile: CustomerProfile | null;
  userEmail: string;
  onOrderCreated: (orderId: string) => void;
}

export function CatalogScreen({
  profile,
  customerProfile,
  userEmail,
  onOrderCreated,
}: Props) {
  const [shops, setShops] = useState<Shop[]>([]);
  const [items, setItems] = useState<CatalogItem[]>([]);
  const [cart, setCart] = useState<CartItemRow[]>([]);
  const [selectedShopId, setSelectedShopId] = useState<string>('ALL');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [cartVisible, setCartVisible] = useState(false);
  const [busyItemId, setBusyItemId] = useState<string | null>(null);
  const [checkingOut, setCheckingOut] = useState(false);
  const [conflicts, setConflicts] = useState<NonNullable<AppErrorInfo['conflicts']>>([]);
  const [conflictModalVisible, setConflictModalVisible] = useState(false);

  const [paymentSession, setPaymentSession] = useState<{
    orderId: string;
    razorpayOrderId: string;
    amountPaise: number;
    keyId: string;
  } | null>(null);

  const loadData = useCallback(async () => {
    const [shopsRes, itemsRes, cartRes] = await Promise.all([
      supabase.from('shops').select('*').order('name'),
      supabase.from('catalog_items').select('*').eq('is_active', true).order('name'),
      supabase.from('cart_items').select('*').eq('customer_id', profile.id),
    ]);

    if (shopsRes.data) setShops(shopsRes.data as Shop[]);
    if (itemsRes.data) setItems(itemsRes.data as CatalogItem[]);
    if (cartRes.data) setCart(cartRes.data as CartItemRow[]);
    setLoading(false);
    setRefreshing(false);
  }, [profile.id]);

  useEffect(() => {
    loadData();
    const channel = supabase
      .channel(`customer-catalog-${profile.id}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'shops' }, () => loadData())
      .on('postgres_changes', { event: '*', schema: 'public', table: 'catalog_items' }, () => loadData())
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'cart_items', filter: `customer_id=eq.${profile.id}` },
        () => loadData(),
      )
      .subscribe();

    return () => {
      supabase.removeChannel(channel);
    };
  }, [loadData, profile.id]);

  const shopById = useMemo(() => new Map(shops.map((s) => [s.id, s])), [shops]);
  const itemById = useMemo(() => new Map(items.map((i) => [i.id, i])), [items]);
  const cartQtyByItem = useMemo(
    () => new Map(cart.map((c) => [c.catalog_item_id, c.quantity])),
    [cart],
  );

  const filteredShops = useMemo(
    () => (selectedShopId === 'ALL' ? shops : shops.filter((s) => s.id === selectedShopId)),
    [shops, selectedShopId],
  );

  const cartGroupedByShop = useMemo(() => {
    const groups = new Map<
      string,
      { shop: Shop; rows: Array<{ item: CatalogItem; quantity: number }>; subtotalPaise: number }
    >();
    for (const c of cart) {
      const item = itemById.get(c.catalog_item_id);
      if (!item) continue;
      const shop = shopById.get(item.shop_id);
      if (!shop) continue;
      const existing = groups.get(shop.id) ?? { shop, rows: [], subtotalPaise: 0 };
      existing.rows.push({ item, quantity: c.quantity });
      existing.subtotalPaise += item.price_paise * c.quantity;
      groups.set(shop.id, existing);
    }
    return Array.from(groups.values());
  }, [cart, itemById, shopById]);

  const totalUnitsInCart = useMemo(
    () => cart.reduce((acc, row) => acc + row.quantity, 0),
    [cart],
  );

  const itemsSubtotalPaise = useMemo(
    () => cartGroupedByShop.reduce((acc, g) => acc + g.subtotalPaise, 0),
    [cartGroupedByShop],
  );

  const grandTotalPaise = itemsSubtotalPaise > 0 ? itemsSubtotalPaise + DELIVERY_FEE_PAISE : 0;

  const updateCartQuantity = async (catalogItemId: string, nextQty: number) => {
    setBusyItemId(catalogItemId);
    try {
      const { error } = await supabase.rpc('upsert_cart_item', {
        p_catalog_item_id: catalogItemId,
        p_quantity: nextQty,
      });
      if (error) {
        const parsed = parseRpcError(error);
        Alert.alert('Cannot Update Cart', parsed.message);
      } else {
        await loadData();
      }
    } finally {
      setBusyItemId(null);
    }
  };

  const startCheckout = async () => {
    if (cart.length === 0) return;
    if (customerProfile?.is_blocked) {
      Alert.alert(
        'Account Restricted',
        'Your account is blocked from placing new orders due to 3 or more abuse strikes.',
      );
      return;
    }

    setCheckingOut(true);
    try {
      const payloadItems = cart
        .map((row) => {
          const item = itemById.get(row.catalog_item_id);
          if (!item) return null;
          return {
            catalog_item_id: row.catalog_item_id,
            quantity: row.quantity,
            seen_unit_price: item.price_paise,
          };
        })
        .filter(Boolean);

      const { data: sessionData } = await supabase.auth.getSession();
      const accessToken = sessionData.session?.access_token;
      if (!accessToken) {
        Alert.alert('Session Expired', 'Please sign in again.');
        return;
      }

      const { data, error } = await supabase.functions.invoke('create-razorpay-order', {
        body: {
          items: payloadItems,
          request_id: newRequestId(),
        },
      });

      if (error) {
        // FunctionsHttpError includes response context
        const ctx = (error as { context?: Response }).context;
        let errBody: AppErrorInfo = { code: 'CHECKOUT_ERROR', message: error.message };
        if (ctx) {
          try {
            const json = await ctx.json();
            errBody = {
              code: String(json?.code ?? 'CHECKOUT_ERROR'),
              message: String(json?.message ?? error.message),
              conflicts: Array.isArray(json?.conflicts) ? json.conflicts : undefined,
            };
          } catch {
            // ignore non-json error response
          }
        }
        await loadData();
        if (errBody.conflicts && errBody.conflicts.length > 0) {
          setConflicts(errBody.conflicts);
          setConflictModalVisible(true);
        } else {
          Alert.alert(
            errBody.code === 'account_restricted' ? 'Account Restricted' : 'Checkout Blocked',
            errBody.message,
          );
        }
        return;
      }

      const res = data as {
        ok: boolean;
        order_id: string;
        razorpay_order_id: string;
        amount_paise: number;
        key_id: string;
      };

      setCartVisible(false);
      setPaymentSession({
        orderId: res.order_id,
        razorpayOrderId: res.razorpay_order_id,
        amountPaise: res.amount_paise,
        keyId: res.key_id,
      });
    } finally {
      setCheckingOut(false);
    }
  };

  const handlePaymentSuccess = async (payload: RazorpaySuccessPayload) => {
    const active = paymentSession;
    setPaymentSession(null);
    if (!active) return;

    setCheckingOut(true);
    try {
      const { data, error } = await supabase.functions.invoke('verify-razorpay-payment', {
        body: {
          order_id: active.orderId,
          razorpay_order_id: payload.razorpay_order_id,
          razorpay_payment_id: payload.razorpay_payment_id,
          razorpay_signature: payload.razorpay_signature,
        },
      });

      await loadData();
      if (error || !(data as { ok?: boolean })?.ok) {
        Alert.alert(
          'Payment Verification',
          'Payment was not activated (or expired and auto-refunded). Check your Orders tab.',
        );
      } else {
        Alert.alert('Order Confirmed', 'Payment captured! Waiting for shops to review your items.');
        onOrderCreated(active.orderId);
      }
    } finally {
      setCheckingOut(false);
    }
  };

  const handlePaymentFailure = async (reason: string, paymentId?: string) => {
    const active = paymentSession;
    setPaymentSession(null);
    if (!active) return;

    await supabase.functions.invoke('verify-razorpay-payment', {
      body: {
        order_id: active.orderId,
        action: 'payment_failed',
        reason,
        razorpay_payment_id: paymentId,
      },
    });
    await loadData();
    Alert.alert(
      'Payment Declined',
      `${reason}. Your cart items are still saved—you can tap Try Again anytime.`,
    );
    setCartVisible(true);
  };

  const handlePaymentDismiss = async () => {
    await handlePaymentFailure('payment_cancelled_by_user');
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
      {customerProfile?.is_blocked && (
        <View style={styles.blockedBanner}>
          <Text style={styles.blockedText}>
            Account restricted (3+ abuse strikes). New checkouts are blocked.
          </Text>
        </View>
      )}

      {/* Shop Filter Pills */}
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        style={styles.filterBar}
        contentContainerStyle={styles.filterContent}
      >
        <TouchableOpacity
          style={[styles.chip, selectedShopId === 'ALL' && styles.chipActive]}
          onPress={() => setSelectedShopId('ALL')}
        >
          <Text style={[styles.chipText, selectedShopId === 'ALL' && styles.chipTextActive]}>
            All Shops
          </Text>
        </TouchableOpacity>
        {shops.map((s) => (
          <TouchableOpacity
            key={s.id}
            style={[styles.chip, selectedShopId === s.id && styles.chipActive]}
            onPress={() => setSelectedShopId(s.id)}
          >
            <Text style={[styles.chipText, selectedShopId === s.id && styles.chipTextActive]}>
              {s.name}
            </Text>
          </TouchableOpacity>
        ))}
      </ScrollView>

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
        {filteredShops.map((shop) => {
          const shopItems = items.filter((i) => i.shop_id === shop.id);
          return (
            <View key={shop.id} style={styles.shopCard}>
              <View style={styles.shopHeader}>
                <View style={{ flex: 1 }}>
                  <Text style={styles.shopName}>{shop.name}</Text>
                  <Text style={styles.shopMeta}>
                    {shop.category} · {shop.neighborhood}
                  </Text>
                </View>
                <StatusPill
                  status={shop.is_open ? 'ready_for_pickup' : 'rejected'}
                  label={shop.is_open ? 'OPEN' : 'CLOSED'}
                />
              </View>

              {shopItems.map((item) => {
                const inCart = cartQtyByItem.get(item.id) ?? 0;
                const canAdd = shop.is_open && item.stock_qty > 0 && inCart < item.stock_qty;
                const isBusy = busyItemId === item.id;

                return (
                  <View key={item.id} style={styles.itemRow}>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.itemName}>{item.name}</Text>
                      <Text style={styles.itemPrice}>
                        {formatInr(item.price_paise)} ·{' '}
                        {item.stock_qty === 0 ? (
                          <Text style={styles.oosText}>Out of Stock</Text>
                        ) : (
                          <Text style={styles.stockText}>{item.stock_qty} in stock</Text>
                        )}
                      </Text>
                    </View>

                    {inCart > 0 ? (
                      <View style={styles.qtyGroup}>
                        <TouchableOpacity
                          style={styles.qtyBtn}
                          disabled={isBusy}
                          onPress={() => updateCartQuantity(item.id, inCart - 1)}
                        >
                          <Text style={styles.qtyBtnText}>-</Text>
                        </TouchableOpacity>
                        <Text style={styles.qtyVal}>{inCart}</Text>
                        <TouchableOpacity
                          style={[styles.qtyBtn, !canAdd && styles.qtyDisabled]}
                          disabled={isBusy || !canAdd}
                          onPress={() => updateCartQuantity(item.id, inCart + 1)}
                        >
                          <Text style={styles.qtyBtnText}>+</Text>
                        </TouchableOpacity>
                      </View>
                    ) : (() => {
                      const isUnavailable = !shop.is_open || item.stock_qty === 0;
                      return (
                        <TouchableOpacity
                          style={[
                            styles.addBtn,
                            isUnavailable && styles.addBtnDisabled,
                            isBusy && !isUnavailable && styles.qtyDisabled,
                          ]}
                          disabled={isBusy || isUnavailable}
                          onPress={() => updateCartQuantity(item.id, 1)}
                        >
                          <Text style={[styles.addBtnText, isUnavailable && styles.addBtnTextDisabled]}>
                            {!shop.is_open ? 'Closed' : item.stock_qty === 0 ? 'Out' : 'Add'}
                          </Text>
                        </TouchableOpacity>
                      );
                    })()}
                  </View>
                );
              })}
            </View>
          );
        })}
      </ScrollView>

      {totalUnitsInCart > 0 && (
        <TouchableOpacity style={styles.cartBar} onPress={() => setCartVisible(true)}>
          <View>
            <Text style={styles.cartBarTitle}>
              {totalUnitsInCart} item{totalUnitsInCart > 1 ? 's' : ''} from {cartGroupedByShop.length} shop
              {cartGroupedByShop.length > 1 ? 's' : ''}
            </Text>
            <Text style={styles.cartBarSub}>
              Total incl. ₹50 delivery: {formatInr(grandTotalPaise)}
            </Text>
          </View>
          <Text style={styles.cartBarCta}>View Cart →</Text>
        </TouchableOpacity>
      )}

      {/* Unified Multi-Shop Cart Modal */}
      <Modal visible={cartVisible} animationType="slide" onRequestClose={() => setCartVisible(false)}>
        <View style={styles.modalRoot}>
          <View style={styles.modalHeader}>
            <Text style={styles.modalTitle}>Unified Cart</Text>
            <TouchableOpacity onPress={() => setCartVisible(false)}>
              <Text style={styles.modalClose}>Close</Text>
            </TouchableOpacity>
          </View>

          <ScrollView contentContainerStyle={styles.scroll}>
            {cartGroupedByShop.map((group) => (
              <View key={group.shop.id} style={styles.shopCard}>
                <View style={styles.shopHeader}>
                  <Text style={styles.shopName}>{group.shop.name}</Text>
                  <Text style={styles.subtotalText}>Subtotal: {formatInr(group.subtotalPaise)}</Text>
                </View>
                {!group.shop.is_open && (
                  <Text style={styles.oosText}>This shop is now closed. Remove its items to checkout.</Text>
                )}
                {group.rows.map(({ item, quantity }) => (
                  <View key={item.id} style={styles.itemRow}>
                    <View style={{ flex: 1 }}>
                      <Text style={styles.itemName}>{item.name}</Text>
                      <Text style={styles.itemPrice}>
                        {formatInr(item.price_paise)} × {quantity} ={' '}
                        {formatInr(item.price_paise * quantity)}
                      </Text>
                    </View>
                    <View style={styles.qtyGroup}>
                      <TouchableOpacity
                        style={styles.qtyBtn}
                        onPress={() => updateCartQuantity(item.id, quantity - 1)}
                      >
                        <Text style={styles.qtyBtnText}>-</Text>
                      </TouchableOpacity>
                      <Text style={styles.qtyVal}>{quantity}</Text>
                      <TouchableOpacity
                        style={[
                          styles.qtyBtn,
                          (quantity >= item.stock_qty || !group.shop.is_open) && styles.qtyDisabled,
                        ]}
                        disabled={quantity >= item.stock_qty || !group.shop.is_open}
                        onPress={() => updateCartQuantity(item.id, quantity + 1)}
                      >
                        <Text style={styles.qtyBtnText}>+</Text>
                      </TouchableOpacity>
                    </View>
                  </View>
                ))}
              </View>
            ))}

            <View style={styles.summaryCard}>
              <View style={styles.summaryRow}>
                <Text style={styles.summaryLabel}>Items Total (tax-inclusive)</Text>
                <Text style={styles.summaryValue}>{formatInr(itemsSubtotalPaise)}</Text>
              </View>
              <View style={styles.summaryRow}>
                <Text style={styles.summaryLabel}>Flat Consolidated Delivery Fee</Text>
                <Text style={styles.summaryValue}>{formatInr(DELIVERY_FEE_PAISE)}</Text>
              </View>
              <View style={[styles.summaryRow, styles.summaryDivider]}>
                <Text style={styles.grandLabel}>Grand Total</Text>
                <Text style={styles.grandValue}>{formatInr(grandTotalPaise)}</Text>
              </View>
            </View>
          </ScrollView>

          <View style={styles.modalFooter}>
            <TouchableOpacity
              style={[styles.payBtn, (checkingOut || cart.length === 0) && styles.qtyDisabled]}
              disabled={checkingOut || cart.length === 0}
              onPress={startCheckout}
            >
              {checkingOut ? (
                <ActivityIndicator color="#FFFFFF" />
              ) : (
                <Text style={styles.payBtnText}>Pay {formatInr(grandTotalPaise)} via Razorpay</Text>
              )}
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      {/* HTTP 409 Price / Stock / Closed Conflict Modal */}
      <Modal
        visible={conflictModalVisible}
        transparent
        animationType="fade"
        onRequestClose={() => setConflictModalVisible(false)}
      >
        <View style={styles.overlay}>
          <View style={styles.dialog}>
            <Text style={styles.dialogTitle}>Cart Updated — Please Confirm</Text>
            <Text style={styles.dialogSub}>
              Live shop prices or availability changed since you added items:
            </Text>
            {conflicts.map((c, idx) => (
              <View key={`${c.catalog_item_id}-${idx}`} style={styles.conflictItem}>
                <Text style={styles.itemName}>{c.item_name ?? c.catalog_item_id}</Text>
                <Text style={styles.conflictReason}>
                  {humanizeReason(c.reason)}
                  {c.reason === 'price_changed'
                    ? `: ${formatInr(c.seen_unit_price)} → ${formatInr(c.current_unit_price)}`
                    : c.reason === 'insufficient_stock'
                      ? `: requested ${c.requested_qty}, available ${c.available_stock}`
                      : ''}
                </Text>
              </View>
            ))}
            <TouchableOpacity
              style={styles.payBtn}
              onPress={() => {
                setConflictModalVisible(false);
                loadData();
              }}
            >
              <Text style={styles.payBtnText}>Review Updated Cart</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      {paymentSession && (
        <RazorpayWebViewModal
          visible={Boolean(paymentSession)}
          keyId={paymentSession.keyId}
          razorpayOrderId={paymentSession.razorpayOrderId}
          amountPaise={paymentSession.amountPaise}
          customerName={profile.full_name}
          customerEmail={userEmail}
          customerPhone={profile.phone}
          onSuccess={handlePaymentSuccess}
          onFailure={handlePaymentFailure}
          onDismiss={handlePaymentDismiss}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1, backgroundColor: '#F8FAFC' },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center' },
  blockedBanner: { backgroundColor: '#FEE2E2', padding: 10 },
  blockedText: { color: '#991B1B', fontWeight: '700', fontSize: 12, textAlign: 'center' },
  filterBar: { maxHeight: 52, backgroundColor: '#FFFFFF', borderBottomWidth: 1, borderBottomColor: '#E2E8F0' },
  filterContent: { paddingHorizontal: 12, paddingVertical: 8, gap: 8, alignItems: 'center' },
  chip: { paddingHorizontal: 12, paddingVertical: 6, borderRadius: 999, backgroundColor: '#F1F5F9' },
  chipActive: { backgroundColor: '#0F766E' },
  chipText: { fontSize: 13, fontWeight: '600', color: '#334155' },
  chipTextActive: { color: '#FFFFFF' },
  scroll: { padding: 12, paddingBottom: 96, gap: 12 },
  shopCard: { backgroundColor: '#FFFFFF', borderRadius: 12, padding: 14, borderWidth: 1, borderColor: '#E2E8F0', gap: 10 },
  shopHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8 },
  shopName: { fontSize: 16, fontWeight: '700', color: '#0F172A' },
  shopMeta: { fontSize: 12, color: '#64748B', marginTop: 2 },
  itemRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingTop: 8, borderTopWidth: 1, borderTopColor: '#F1F5F9', gap: 10 },
  itemName: { fontSize: 14, fontWeight: '600', color: '#0F172A' },
  itemPrice: { fontSize: 13, color: '#334155', marginTop: 2 },
  stockText: { color: '#0F766E', fontWeight: '600' },
  oosText: { color: '#B91C1C', fontWeight: '700' },
  addBtn: { backgroundColor: '#0F766E', paddingHorizontal: 14, paddingVertical: 7, borderRadius: 8 },
  addBtnDisabled: { backgroundColor: '#E2E8F0' },
  addBtnText: { color: '#FFFFFF', fontWeight: '700', fontSize: 13 },
  addBtnTextDisabled: { color: '#64748B' },
  qtyGroup: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  qtyBtn: { width: 30, height: 30, borderRadius: 8, backgroundColor: '#0F766E', alignItems: 'center', justifyContent: 'center' },
  qtyBtnText: { color: '#FFFFFF', fontWeight: '800', fontSize: 16 },
  qtyVal: { fontWeight: '700', fontSize: 14, minWidth: 18, textAlign: 'center' },
  qtyDisabled: { opacity: 0.35 },
  cartBar: {
    position: 'absolute',
    left: 12,
    right: 12,
    bottom: 12,
    backgroundColor: '#0F766E',
    borderRadius: 12,
    paddingHorizontal: 16,
    paddingVertical: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    elevation: 4,
  },
  cartBarTitle: { color: '#FFFFFF', fontWeight: '800', fontSize: 14 },
  cartBarSub: { color: '#CCFBF1', fontSize: 12, marginTop: 2 },
  cartBarCta: { color: '#FFFFFF', fontWeight: '800', fontSize: 14 },
  modalRoot: { flex: 1, backgroundColor: '#F8FAFC' },
  modalHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    padding: 16,
    backgroundColor: '#FFFFFF',
    borderBottomWidth: 1,
    borderBottomColor: '#E2E8F0',
  },
  modalTitle: { fontSize: 18, fontWeight: '800', color: '#0F172A' },
  modalClose: { color: '#0F766E', fontWeight: '700', fontSize: 15 },
  subtotalText: { fontSize: 13, fontWeight: '700', color: '#0F766E' },
  summaryCard: { backgroundColor: '#FFFFFF', borderRadius: 12, padding: 14, borderWidth: 1, borderColor: '#E2E8F0', gap: 8 },
  summaryRow: { flexDirection: 'row', justifyContent: 'space-between' },
  summaryLabel: { color: '#475569', fontSize: 13 },
  summaryValue: { color: '#0F172A', fontWeight: '600', fontSize: 13 },
  summaryDivider: { borderTopWidth: 1, borderTopColor: '#E2E8F0', paddingTop: 8, marginTop: 4 },
  grandLabel: { fontSize: 15, fontWeight: '800', color: '#0F172A' },
  grandValue: { fontSize: 15, fontWeight: '800', color: '#0F766E' },
  modalFooter: { padding: 14, backgroundColor: '#FFFFFF', borderTopWidth: 1, borderTopColor: '#E2E8F0' },
  payBtn: { backgroundColor: '#0F766E', borderRadius: 10, paddingVertical: 14, alignItems: 'center' },
  payBtnText: { color: '#FFFFFF', fontWeight: '800', fontSize: 15 },
  overlay: { flex: 1, backgroundColor: 'rgba(15, 23, 42, 0.55)', justifyContent: 'center', padding: 20 },
  dialog: { backgroundColor: '#FFFFFF', borderRadius: 14, padding: 18, gap: 10 },
  dialogTitle: { fontSize: 17, fontWeight: '800', color: '#0F172A' },
  dialogSub: { fontSize: 13, color: '#475569' },
  conflictItem: { backgroundColor: '#FEF2F2', padding: 10, borderRadius: 8 },
  conflictReason: { color: '#991B1B', fontSize: 12, marginTop: 2 },
});
