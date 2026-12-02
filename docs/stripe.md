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

Open the console, ask for a USD 12.00 refund on `O-1001`, and inspect the proposed amount and order. At this point the helpdesk has only reserved 1,200 cents locally. The reviewer can deny the request to release the reservation. Approving durably queues the amount and bound PaymentIntent for the refund worker. A successful receipt updates the order and appends a ticket note containing the refund ID. Find that ID under **Payments** in your Stripe test dashboard and compare the amount.

## Retries and delayed receipts

The approval UUID is the Stripe idempotency key. After a lost response, the worker retries the original approval with the same key. The persisted status stays `processing` and reserves the amount until the outcome is known. With a recorded provider refund ID, the worker fetches its status using a read-only request. A pending result schedules a later poll. The helpdesk records the debit exactly once after Stripe reports success.

If the worker still has no refund ID 23 hours after the first attempt, it reads the refund list for the configured PaymentIntent. It accepts a single refund whose approval UUID, PaymentIntent, amount and currency match the request. A successful receipt settles the local ledger, a failed receipt releases the reservation, and a pending receipt saves its ID for the next check. Recovery uses only GET requests after this cutoff because Stripe can prune old idempotency keys.

If the provider cannot establish a single matching outcome, the amount stays reserved. Inspect the PaymentIntent and approval UUID in the Stripe test dashboard and request logs. The reviewer can select **Resume retries** on the original approval once the discrepancy has been investigated. The [operator guide](refund-operations.md) describes the retry schedule and reconciliation queue.

Without Stripe configuration, the application exercises the same review workflow against a local ledger. Local receipt IDs begin with `demo_`. The credential-free adapter tests check request construction, restart recovery and pending receipts:

```bash
node --test tests/helpdesk.test.mjs
```

[Stripe test payments](https://docs.stripe.com/testing) · [Create a refund](https://docs.stripe.com/api/refunds/create) · [List refunds](https://docs.stripe.com/api/refunds/list) · [Stripe idempotency](https://docs.stripe.com/api/idempotent_requests)

For an unattended integration check against a real Stripe sandbox, run the following with `STRIPE_SECRET_KEY` loaded. It creates a separate test payment, queues a one-cent refund and queries Stripe’s refund list for that PaymentIntent. The expected counts are zero before approval, one after approval and one after replay. Both post-approval reads verify the same successful refund ID, amount, currency and approval metadata against the local ledger. The script also checks the ticket note and prints the observed counts and test transaction IDs.

```bash
node scripts/verify-stripe-test.mjs
```
