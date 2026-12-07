import React, { useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { isSupabaseConfigured } from '../lib/config';
import { supabase } from '../lib/supabase';

const TEST_ACCOUNTS = [
  { role: 'Customer 1', label: 'Aarav Mehta', email: 'customer1@localmarket.test' },
  { role: 'Customer 2', label: 'Priya Nair', email: 'customer2@localmarket.test' },
  { role: 'Shop 1', label: 'FreshBasket Groceries', email: 'shop.grocery@localmarket.test' },
  { role: 'Shop 2', label: 'CarePlus Pharmacy', email: 'shop.pharmacy@localmarket.test' },
  { role: 'Shop 3', label: 'Paws & Whiskers Pet', email: 'shop.pet@localmarket.test' },
  { role: 'Driver 1', label: 'Vikram Rao', email: 'driver1@localmarket.test' },
  { role: 'Driver 2', label: 'Suresh Gowda', email: 'driver2@localmarket.test' },
];

export function LoginScreen() {
  const [email, setEmail] = useState('customer1@localmarket.test');
  const [password, setPassword] = useState('Test@1234');
  const [loading, setLoading] = useState(false);

  const handleLogin = async (overrideEmail?: string) => {
    const targetEmail = (overrideEmail ?? email).trim();
    if (!targetEmail || !password) {
      Alert.alert('Missing Credentials', 'Enter email and password.');
      return;
    }
    if (!isSupabaseConfigured()) {
      Alert.alert(
        'Configuration Missing',
        'Set EXPO_PUBLIC_SUPABASE_URL and EXPO_PUBLIC_SUPABASE_ANON_KEY in app/.env before signing in.',
      );
      return;
    }

    setLoading(true);
    try {
      const { error } = await supabase.auth.signInWithPassword({
        email: targetEmail,
        password,
      });
      if (error) {
        Alert.alert('Sign In Failed', error.message);
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <ScrollView contentContainerStyle={styles.container}>
      <View style={styles.hero}>
        <Text style={styles.brand}>InstaSupply</Text>
        <Text style={styles.subtitle}>Local Multi-Merchant Marketplace · Indiranagar</Text>
      </View>

      {!isSupabaseConfigured() && (
        <View style={styles.warningBox}>
          <Text style={styles.warningTitle}>Supabase Env Not Configured</Text>
          <Text style={styles.warningText}>
            Copy app/.env.example to app/.env and add your project URL, anon key, and Razorpay test key.
          </Text>
        </View>
      )}

      <View style={styles.card}>
        <Text style={styles.cardTitle}>Sign In</Text>

        <Text style={styles.label}>Email</Text>
        <TextInput
          style={styles.input}
          autoCapitalize="none"
          keyboardType="email-address"
          value={email}
          onChangeText={setEmail}
          placeholder="email@localmarket.test"
        />

        <Text style={styles.label}>Password</Text>
        <TextInput
          style={styles.input}
          secureTextEntry
          value={password}
          onChangeText={setPassword}
          placeholder="Password"
        />

        <TouchableOpacity
          style={[styles.primaryBtn, loading && styles.disabledBtn]}
          onPress={() => handleLogin()}
          disabled={loading}
        >
          {loading ? (
            <ActivityIndicator color="#FFFFFF" />
          ) : (
            <Text style={styles.primaryBtnText}>Sign In</Text>
          )}
        </TouchableOpacity>
      </View>

      <View style={styles.card}>
        <Text style={styles.cardTitle}>Quick Test Accounts (Password: Test@1234)</Text>
        <Text style={styles.helper}>Tap any account to fill and sign in via Supabase Auth:</Text>
        <View style={styles.grid}>
          {TEST_ACCOUNTS.map((acc) => (
            <TouchableOpacity
              key={acc.email}
              style={styles.quickBtn}
              disabled={loading}
              onPress={() => {
                setEmail(acc.email);
                setPassword('Test@1234');
                handleLogin(acc.email);
              }}
            >
              <Text style={styles.quickRole}>{acc.role}</Text>
              <Text style={styles.quickLabel}>{acc.label}</Text>
              <Text style={styles.quickEmail}>{acc.email}</Text>
            </TouchableOpacity>
          ))}
        </View>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { padding: 16, paddingBottom: 40, backgroundColor: '#F8FAFC', flexGrow: 1 },
  hero: { marginTop: 12, marginBottom: 18 },
  brand: { fontSize: 28, fontWeight: '800', color: '#0F766E' },
  subtitle: { fontSize: 13, color: '#475569', marginTop: 4 },
  warningBox: { backgroundColor: '#FEF3C7', padding: 12, borderRadius: 10, marginBottom: 14, borderWidth: 1, borderColor: '#F59E0B' },
  warningTitle: { fontWeight: '700', color: '#92400E', fontSize: 13 },
  warningText: { color: '#92400E', fontSize: 12, marginTop: 4 },
  card: { backgroundColor: '#FFFFFF', borderRadius: 12, padding: 16, marginBottom: 16, borderWidth: 1, borderColor: '#E2E8F0' },
  cardTitle: { fontSize: 16, fontWeight: '700', color: '#0F172A', marginBottom: 10 },
  label: { fontSize: 12, fontWeight: '600', color: '#475569', marginTop: 8, marginBottom: 4 },
  input: {
    borderWidth: 1,
    borderColor: '#CBD5E1',
    borderRadius: 8,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 14,
    backgroundColor: '#FFFFFF',
    color: '#0F172A',
  },
  primaryBtn: {
    backgroundColor: '#0F766E',
    borderRadius: 8,
    paddingVertical: 12,
    alignItems: 'center',
    marginTop: 16,
  },
  disabledBtn: { opacity: 0.6 },
  primaryBtnText: { color: '#FFFFFF', fontWeight: '700', fontSize: 15 },
  helper: { fontSize: 12, color: '#64748B', marginBottom: 10 },
  grid: { gap: 8 },
  quickBtn: {
    borderWidth: 1,
    borderColor: '#E2E8F0',
    borderRadius: 8,
    padding: 10,
    backgroundColor: '#F8FAFC',
  },
  quickRole: { fontSize: 11, fontWeight: '800', color: '#0F766E', textTransform: 'uppercase' },
  quickLabel: { fontSize: 14, fontWeight: '700', color: '#0F172A', marginTop: 1 },
  quickEmail: { fontSize: 12, color: '#475569', marginTop: 1 },
});
