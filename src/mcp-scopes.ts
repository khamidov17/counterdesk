// OAuth scope required for each MCP tool. A token that lacks the scope cannot call the tool, and
// tools/list only shows the tools a token may call.
export const toolScopes: Record<string, string> = {
  lookup_order: 'orders:read',
  update_ticket: 'tickets:write',
  request_refund: 'refunds:request',
  request_account_deletion: 'accounts:request_deletion',
};
