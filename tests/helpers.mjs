import { createHelpdesk as create } from '../src/helpdesk.ts';

// Most tests exercise the refund flow, not the lookup rule. This wrapper reads the order first,
// as the agent does. `desk.rawExecute` skips the lookup for the tests that cover the rule itself.
export function createHelpdesk(options) {
  const desk = create(options);
  const execute = desk.execute;
  desk.rawExecute = execute;
  desk.execute = async (name, input, context) => {
    if (name === 'request_refund') await execute('lookup_order', { orderId: input.orderId }, context);
    return execute(name, input, context);
  };
  return desk;
}
