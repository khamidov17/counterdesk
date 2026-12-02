# Refund a Stripe test payment

Use a separate data directory for each payment fixture. The database binds its ledger to a payment mode and PaymentIntent on first startup. Order `O-1001` on ticket `T-1001` represents a USD 49.00 payment. The second fixture belongs to another customer and has no Stripe payment attached.

## Create the fixture

Use a Stripe sandbox or test-mode account and load its secret key into the server environment. The fixture script accepts keys beginning with `sk_test_` and charges Stripe's `pm_card_visa` test payment method. Each invocation creates one new test payment.

```bash
# Load STRIPE_SECRET_KEY from your local secret manager first.
export STRIPE_PAYMENT_INTENT="$(node scripts/create-stripe-fixture.mjs)"
test -n "$STRIPE_PAYMENT_INTENT" || exit 1
export DATA_DIR="./data/stripe-$STRIPE_PAYMENT_INTENT"
export REVIEWER_TOKEN="$(openssl rand -hex 32)"  # use this token in the review dialog
npm start
```

Open the console, ask for a USD 12.00 refund on `O-1001`, and inspect the proposed amount and order. At this point the helpdesk has only reserved 1,200 cents locally. The reviewer can deny the request to release the reservation. Approving sends the amount and bound PaymentIntent to Stripe. A successful receipt updates the order and appends a ticket note containing the refund ID. Find that ID under **Payments** in your Stripe test dashboard and compare the amount.

## Retries and delayed receipts

The approval UUID is the Stripe idempotency key. If the response is lost, approve the same request again. Its persisted status remains `processing` and reserves the amount until the outcome is known. With a recorded provider refund ID, a retry fetches its status using a read-only request. A pending result requires another reviewer retry. The helpdesk records the debit exactly once after Stripe reports success.

If no refund ID was received within 23 hours, the server blocks another creation attempt because Stripe may eventually expire the idempotency key. Use Stripe's test dashboard or request logs to reconcile that approval UUID and order. Keep the database intact while investigating. Automatic webhook reconciliation is outside the current implementation.

Without Stripe configuration, the application exercises the same review workflow against a local ledger. Local receipt IDs begin with `demo_`. The credential-free adapter tests check request construction, restart recovery and pending receipts:

```bash
node --test tests/helpdesk.test.mjs
```

[Stripe test payments](https://docs.stripe.com/testing) · [Create a refund](https://docs.stripe.com/api/refunds/create) · [Stripe idempotency](https://docs.stripe.com/api/idempotent_requests)

For an unattended integration check against a real Stripe sandbox, run the following with `STRIPE_SECRET_KEY` loaded. It creates a separate test payment, verifies that the proposed refund has no financial effect, approves one cent, repeats the approval, then checks the balance and ticket note. A successful run prints the Stripe test payment and refund IDs.

```bash
node scripts/verify-stripe-test.mjs
```
