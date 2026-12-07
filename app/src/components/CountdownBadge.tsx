import React, { useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { formatRemaining } from '../lib/format';

interface Props {
  deadlineIso: string | null | undefined;
  prefix?: string;
  onExpire?: () => void;
  urgentWhenExpired?: boolean;
  expiredLabel?: string;
}

export function CountdownBadge({
  deadlineIso,
  prefix = 'Time left',
  onExpire,
  urgentWhenExpired = true,
  expiredLabel = 'Expired',
}: Props) {
  const [nowMs, setNowMs] = useState(Date.now());
  const [fired, setFired] = useState(false);

  useEffect(() => {
    setFired(false);
    const id = setInterval(() => {
      setNowMs(Date.now());
    }, 1000);
    return () => clearInterval(id);
  }, [deadlineIso]);

  const remaining = formatRemaining(deadlineIso, nowMs);
  const expired = remaining === '00:00';

  useEffect(() => {
    if (expired && !fired && onExpire) {
      setFired(true);
      onExpire();
    }
  }, [expired, fired, onExpire]);

  if (!remaining) return null;

  return (
    <View style={[styles.badge, expired && urgentWhenExpired ? styles.expired : styles.active]}>
      <Text style={[styles.text, expired && urgentWhenExpired ? styles.expiredText : styles.activeText]}>
        {expired ? expiredLabel : `${prefix}: ${remaining}`}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  badge: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 6,
    alignSelf: 'flex-start',
  },
  active: {
    backgroundColor: '#EFF6FF',
  },
  expired: {
    backgroundColor: '#FEF2F2',
  },
  text: {
    fontSize: 12,
    fontWeight: '600',
  },
  activeText: {
    color: '#1D4ED8',
  },
  expiredText: {
    color: '#B91C1C',
  },
});
