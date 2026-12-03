import { contextFromTraceparent, contextOf, failSpan, type Tracer } from './otel.ts';
import type { RefundAttempt, RefundOutcome, ReviewEvent } from './helpdesk-domain.ts';

// A refund's later steps (the human review and each worker attempt) continue the trace of the agent turn
// that requested it. The request's traceparent is stored with the approval.

export function traceReview(tracer: Tracer, event: ReviewEvent) {
  const span = tracer.startSpan(
    'helpdesk.review ' + event.decision,
    {
      startTime: event.startedAt,
      attributes: {
        'support.ticket.id': event.ticketId,
        'support.conversation.id': event.ticketId,
        'support.approval.id': event.approvalId,
        'support.action': event.action,
        'support.decision': event.decision,
        'support.status': event.status,
      },
    },
    contextFromTraceparent(event.traceparent),
  );
  if (event.errorCode) failSpan(span, undefined, event.errorCode);
  span.end(event.startedAt + event.durationMs);
}

export function traceRefundAttempt(tracer: Tracer, input: RefundAttempt) {
  const attrs = {
    'support.ticket.id': input.ticketId,
    'support.conversation.id': input.ticketId,
    'support.approval.id': input.approvalId,
    'support.attempt': input.attempt,
    'support.lease.expires_at': input.leaseExpiresAt,
  };
  const attempt = tracer.startSpan(
    'refund.attempt',
    { startTime: input.startedAt, attributes: attrs },
    contextFromTraceparent(input.traceparent),
  );
  const parent = contextOf(attempt);
  // The claim is written at once. If this worker dies, it is the only record of the attempt.
  tracer
    .startSpan('refund.claim', { startTime: input.startedAt, attributes: attrs }, parent)
    .end(input.startedAt);
  return (outcome: RefundOutcome) => {
    const provider = tracer.startSpan(
      'refund.provider',
      {
        startTime: input.startedAt,
        attributes: { ...attrs, 'support.provider.status': outcome.providerStatus },
      },
      parent,
    );
    if (outcome.providerStatus === 'unconfirmed') failSpan(provider, undefined, 'provider_unconfirmed');
    provider.end(outcome.providerEndedAt);
    const settle = tracer.startSpan(
      'refund.settle',
      { startTime: outcome.providerEndedAt, attributes: { ...attrs, 'support.status': outcome.status } },
      parent,
    );
    if (outcome.errorCode) failSpan(settle, undefined, outcome.errorCode);
    settle.end();
    attempt.setAttribute('support.status', outcome.status);
    if (outcome.errorCode) failSpan(attempt, undefined, outcome.errorCode);
    attempt.end();
  };
}
