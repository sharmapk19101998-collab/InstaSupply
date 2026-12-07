import React, { useMemo, useRef } from 'react';
import { ActivityIndicator, Modal, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { WebView, WebViewMessageEvent } from 'react-native-webview';
import { formatInr } from '../lib/format';

export interface RazorpaySuccessPayload {
  razorpay_payment_id: string;
  razorpay_order_id: string;
  razorpay_signature: string;
}

interface Props {
  visible: boolean;
  keyId: string;
  razorpayOrderId: string;
  amountPaise: number;
  customerName: string;
  customerEmail: string;
  customerPhone: string;
  onSuccess: (payload: RazorpaySuccessPayload) => void;
  onFailure: (reason: string, paymentId?: string) => void;
  onDismiss: () => void;
}

export function RazorpayWebViewModal({
  visible,
  keyId,
  razorpayOrderId,
  amountPaise,
  customerName,
  customerEmail,
  customerPhone,
  onSuccess,
  onFailure,
  onDismiss,
}: Props) {
  const handledRef = useRef(false);

  const html = useMemo(() => {
    const configJson = JSON.stringify({
      key: keyId,
      amount: amountPaise,
      currency: 'INR',
      name: 'InstaSupply Local Market',
      description: 'Unified Multi-Shop Order',
      order_id: razorpayOrderId,
      prefill: {
        name: customerName,
        email: customerEmail,
        contact: customerPhone.replace(/\s+/g, ''),
      },
      theme: { color: '#0F766E' },
    });

    return `<!doctype html>
<html>
  <head>
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <script src="https://checkout.razorpay.com/v1/checkout.js"></script>
    <style>
      body { font-family: -apple-system, BlinkMacSystemFont, sans-serif; display: flex; flex-direction: column; align-items: center; justify-content: center; min-height: 100vh; margin: 0; background: #f8fafc; color: #0f172a; padding: 24px; text-align: center; }
      .btn { margin-top: 16px; background: #0f766e; color: white; border: none; padding: 12px 20px; border-radius: 8px; font-size: 16px; font-weight: 600; }
    </style>
  </head>
  <body>
    <h3>Opening Razorpay Test Checkout...</h3>
    <p>Please complete payment in the Razorpay dialog.</p>
    <button class="btn" onclick="openCheckout()">Re-open Payment Sheet</button>
    <script>
      function postMsg(obj) {
        if (window.ReactNativeWebView && window.ReactNativeWebView.postMessage) {
          window.ReactNativeWebView.postMessage(JSON.stringify(obj));
        }
      }
      function openCheckout() {
        try {
          var cfg = ${configJson};
          cfg.handler = function (response) {
            postMsg({
              type: 'PAYMENT_SUCCESS',
              razorpay_payment_id: response.razorpay_payment_id,
              razorpay_order_id: response.razorpay_order_id,
              razorpay_signature: response.razorpay_signature
            });
          };
          cfg.modal = {
            ondismiss: function () {
              postMsg({ type: 'PAYMENT_DISMISSED' });
            }
          };
          var rzp = new Razorpay(cfg);
          rzp.on('payment.failed', function (resp) {
            postMsg({
              type: 'PAYMENT_FAILED',
              reason: (resp && resp.error && resp.error.description) ? resp.error.description : 'Payment failed',
              payment_id: resp && resp.error && resp.error.metadata ? resp.error.metadata.payment_id : undefined
            });
          });
          rzp.open();
        } catch (err) {
          postMsg({ type: 'PAYMENT_FAILED', reason: err && err.message ? err.message : 'Checkout init error' });
        }
      }
      window.addEventListener('load', openCheckout);
    </script>
  </body>
</html>`;
  }, [keyId, amountPaise, razorpayOrderId, customerName, customerEmail, customerPhone]);

  const handleMessage = (event: WebViewMessageEvent) => {
    if (handledRef.current) return;
    try {
      const msg = JSON.parse(event.nativeEvent.data);
      if (msg.type === 'PAYMENT_SUCCESS') {
        handledRef.current = true;
        onSuccess({
          razorpay_payment_id: msg.razorpay_payment_id,
          razorpay_order_id: msg.razorpay_order_id,
          razorpay_signature: msg.razorpay_signature,
        });
      } else if (msg.type === 'PAYMENT_FAILED') {
        handledRef.current = true;
        onFailure(msg.reason ?? 'Payment failed', msg.payment_id);
      } else if (msg.type === 'PAYMENT_DISMISSED') {
        handledRef.current = true;
        onDismiss();
      }
    } catch {
      // ignore malformed messages
    }
  };

  if (!visible) return null;
  handledRef.current = false;

  return (
    <Modal visible={visible} animationType="slide" onRequestClose={onDismiss}>
      <SafeAreaView style={styles.container}>
        <View style={styles.header}>
          <View>
            <Text style={styles.title}>Razorpay Test Checkout</Text>
            <Text style={styles.subtitle}>Total: {formatInr(amountPaise)}</Text>
          </View>
          <TouchableOpacity onPress={onDismiss} style={styles.closeBtn}>
            <Text style={styles.closeText}>Cancel</Text>
          </TouchableOpacity>
        </View>
        <WebView
          originWhitelist={['*']}
          source={{ html, baseUrl: 'https://checkout.razorpay.com' }}
          onMessage={handleMessage}
          javaScriptEnabled
          domStorageEnabled
          startInLoadingState
          renderLoading={() => (
            <View style={styles.loader}>
              <ActivityIndicator size="large" color="#0F766E" />
            </View>
          )}
        />
      </SafeAreaView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#FFFFFF' },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: '#E2E8F0',
  },
  title: { fontSize: 16, fontWeight: '700', color: '#0F172A' },
  subtitle: { fontSize: 13, color: '#0F766E', fontWeight: '600', marginTop: 2 },
  closeBtn: { paddingHorizontal: 12, paddingVertical: 6, backgroundColor: '#FEE2E2', borderRadius: 6 },
  closeText: { color: '#991B1B', fontWeight: '700', fontSize: 13 },
  loader: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, alignItems: 'center', justifyContent: 'center', backgroundColor: '#F8FAFC' },
});
