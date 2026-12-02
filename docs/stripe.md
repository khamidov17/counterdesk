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

If the server still has no refund ID 23 hours after the first attempt, choose **Check provider status**. The helpdesk reads every page of refunds for the configured PaymentIntent. It accepts a single refund whose approval UUID, PaymentIntent, amount and currency match the request. A successful receipt settles the local ledger, a failed receipt releases the reservation, and a pending receipt saves its ID for the next check. Recovery uses only GET requests after this cutoff because Stripe can prune old idempotency keys.

If Stripe returns no match or conflicting records, the amount stays reserved. Inspect the PaymentIntent and the approval UUID in Stripe’s test dashboard and request logs. The reviewer can check again when Stripe has a matching record. Status checks require a reviewer action.

Without Stripe configuration, the application exercises the same review workflow against a local ledger. Local receipt IDs begin with `demo_`. The credential-free adapter tests check request construction, restart recovery and pending receipts:

```bash
node --test tests/helpdesk.test.mjs
```

[Stripe test payments](https://docs.stripe.com/testing) · [Create a refund](https://docs.stripe.com/api/refunds/create) · [List refunds](https://docs.stripe.com/api/refunds/list) · [Stripe idempotency](https://docs.stripe.com/api/idempotent_requests)

For an unattended integration check against a real Stripe sandbox, run the following with `STRIPE_SECRET_KEY` loaded. It creates a separate test payment, queues a one-cent refund and queries Stripe’s refund list for that PaymentIntent. The expected counts are zero before approval, one after approval and one after replay. Both post-approval reads verify the same successful refund ID, amount, currency and approval metadata against the local ledger. The script also checks the ticket note and prints the observed counts and test transaction IDs.

```bash
node scripts/verify-stripe-test.mjs
```
