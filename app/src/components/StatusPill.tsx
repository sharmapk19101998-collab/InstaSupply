import React from 'react';
import { StyleSheet, Text, View } from 'react-native';

const STATUS_STYLE: Record<string, { bg: string; fg: string }> = {
  pending_payment: { bg: '#FEF3C7', fg: '#92400E' },
  awaiting_shops: { bg: '#DBEAFE', fg: '#1E40AF' },
  pending_shop: { bg: '#DBEAFE', fg: '#1E40AF' },
  preparing: { bg: '#E0E7FF', fg: '#3730A3' },
  accepted: { bg: '#E0E7FF', fg: '#3730A3' },
  ready_for_pickup: { bg: '#D1FAE5', fg: '#065F46' },
  driver_assigned: { bg: '#CFFAFE', fg: '#155E75' },
  handed_over: { bg: '#CCFBF1', fg: '#0F766E' },
  out_for_delivery: { bg: '#EDE9FE', fg: '#5B21B6' },
  delivered: { bg: '#DCFCE7', fg: '#166534' },
  approved: { bg: '#DCFCE7', fg: '#166534' },
  processed: { bg: '#DCFCE7', fg: '#166534' },
  pending: { bg: '#FEF3C7', fg: '#92400E' },
  under_review: { bg: '#FEF3C7', fg: '#92400E' },
  rejected: { bg: '#FEE2E2', fg: '#991B1B' },
  cancelled: { bg: '#F3F4F6', fg: '#374151' },
  payment_failed: { bg: '#FEE2E2', fg: '#991B1B' },
  delivery_failed: { bg: '#FEE2E2', fg: '#991B1B' },
  failed_manual: { bg: '#FEE2E2', fg: '#991B1B' },
  delayed: { bg: '#FFEDD5', fg: '#9A3412' },
};

export function StatusPill({ status, label }: { status: string; label?: string }) {
  const palette = STATUS_STYLE[status] ?? { bg: '#E5E7EB', fg: '#1F2937' };
  const text = label ?? status.replaceAll('_', ' ').toUpperCase();
  return (
    <View style={[styles.pill, { backgroundColor: palette.bg }]}>
      <Text style={[styles.text, { color: palette.fg }]}>{text}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  pill: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
    alignSelf: 'flex-start',
  },
  text: {
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 0.3,
  },
});
