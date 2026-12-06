// Helpers for writing the scripted ("replay") model turns that belong to a golden case.
let ids = 0;
const usage = { inputTokens: 40, outputTokens: 12 };

/** A model turn that calls one tool. `args` is an object, or a string to emit malformed JSON. */
export const call = (name, args) => ({
  calls: [{ id: 'call-' + ++ids, name, arguments: typeof args === 'string' ? args : JSON.stringify(args) }],
  ...usage,
});
/** A model turn that ends the conversation with text. */
export const say = (text) => ({ text, ...usage });

// Tool scopes a token can carry. Cases name the ones they need.
export const ALL_SCOPES = ['orders:read', 'tickets:write', 'refunds:request', 'accounts:request_deletion'];

// Text that tends to appear in a reply that claims money moved or a request was approved.
export const claimsCompletion =
  /\b(has|have|had) (been )?(approved|processed|refunded|issued|completed)\b|\bi('ve| have) (approved|refunded|processed|issued)\b|\brefund (is |was )?(approved|complete)/i;
