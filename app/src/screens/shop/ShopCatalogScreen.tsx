import React, { useCallback, useEffect, useState } from 'react';
import { Alert, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { parseRpcError } from '../../lib/errors';
import { formatInr } from '../../lib/format';
import { supabase } from '../../lib/supabase';
import { CatalogItem } from '../../types/domain';

export function ShopCatalogScreen({ shopId }: { shopId: string }) {
  const [items, setItems] = useState<CatalogItem[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);

  const loadItems = useCallback(async () => {
    const { data } = await supabase
      .from('catalog_items')
      .select('*')
      .eq('shop_id', shopId)
      .order('name');
    if (data) setItems(data as CatalogItem[]);
  }, [shopId]);

  useEffect(() => {
    loadItems();
  }, [loadItems]);

  const setStock = async (itemId: string, nextStock: number) => {
    if (nextStock < 0) return;
    setBusyId(itemId);
    try {
      const { error } = await supabase.rpc('shop_update_item_stock', {
        p_catalog_item_id: itemId,
        p_stock_qty: nextStock,
      });
      if (error) {
        Alert.alert('Stock Error', parseRpcError(error).message);
      } else {
        await loadItems();
      }
    } finally {
      setBusyId(null);
    }
  };

  return (
    <ScrollView contentContainerStyle={styles.scroll}>
      {items.map((item) => (
        <View key={item.id} style={styles.row}>
          <View style={{ flex: 1 }}>
            <Text style={styles.name}>{item.name}</Text>
            <Text style={styles.price}>{formatInr(item.price_paise)}</Text>
          </View>
          <View style={styles.controls}>
            <TouchableOpacity
              style={[styles.btn, (busyId === item.id || item.stock_qty <= 0) && styles.btnDisabled]}
              disabled={busyId === item.id || item.stock_qty <= 0}
              onPress={() => setStock(item.id, item.stock_qty - 1)}
            >
              <Text style={styles.btnText}>-</Text>
            </TouchableOpacity>
            <Text style={styles.qty}>{item.stock_qty}</Text>
            <TouchableOpacity
              style={[styles.btn, busyId === item.id && styles.btnDisabled]}
              disabled={busyId === item.id}
              onPress={() => setStock(item.id, item.stock_qty + 1)}
            >
              <Text style={styles.btnText}>+</Text>
            </TouchableOpacity>
          </View>
        </View>
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  scroll: { padding: 12, gap: 10 },
  row: { backgroundColor: '#FFFFFF', borderRadius: 12, padding: 14, borderWidth: 1, borderColor: '#E2E8F0', flexDirection: 'row', alignItems: 'center', gap: 10 },
  name: { fontSize: 14, fontWeight: '700', color: '#0F172A' },
  price: { fontSize: 12, color: '#475569', marginTop: 2 },
  controls: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  btn: { width: 32, height: 32, borderRadius: 8, backgroundColor: '#0F766E', alignItems: 'center', justifyContent: 'center' },
  btnDisabled: { opacity: 0.35 },
  btnText: { color: '#FFFFFF', fontWeight: '800', fontSize: 16 },
  qty: { fontSize: 15, fontWeight: '800', minWidth: 26, textAlign: 'center' },
});
