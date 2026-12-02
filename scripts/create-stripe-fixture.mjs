// Prints only the PaymentIntent ID so callers can capture it in a shell variable.
const key = process.env.STRIPE_SECRET_KEY;
if (!key || !/^sk_test_[A-Za-z0-9]+$/.test(key)) {
  throw new Error('Set STRIPE_SECRET_KEY to a Stripe test-mode secret key.');
}
const response = await fetch('https://api.stripe.com/v1/payment_intents', {
  method: 'POST',
  headers: { Authorization: 'Bearer ' + key },
  redirect: 'error',
  signal: AbortSignal.timeout(10000),
  body: new URLSearchParams({
    amount: '4900',
    currency: 'usd',
    confirm: 'true',
    payment_method: 'pm_card_visa',
    'payment_method_types[]': 'card',
    'metadata[helpdesk_order]': 'O-1001',
    description: 'Support agent open-source demo / order O-1001',
  }),
});
if (!response.ok) throw new Error('Stripe rejected fixture creation (HTTP ' + response.status + ').');
const payment = await response.json();
if (payment.status !== 'succeeded' || payment.livemode !== false || !/^pi_[A-Za-z0-9]+$/.test(payment.id)) {
  throw new Error('Stripe did not return a successful test-mode payment.');
}
console.log(payment.id);
