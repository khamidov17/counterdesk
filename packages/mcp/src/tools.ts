type Field = {
  type: "string" | "integer";
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  minimum?: number;
  maximum?: number;
  description: string;
};
const orderId: Field = {
  type: "string",
  pattern: "^O-[0-9]{4,12}$",
  maxLength: 14,
  description: "Order identifier on this customer's account.",
};
function textField(description: string, maxLength: number): Field {
  return {
    type: "string",
    minLength: 1,
    maxLength,
    pattern: "\\S",
    description,
  };
}
const reason = textField("Specific reason given by the customer.", 500);
function tool(
  name: string,
  description: string,
  properties: Record<string, Field>,
) {
  return {
    name,
    description,
    inputSchema: {
      type: "object" as const,
      properties,
      required: Object.keys(properties),
      additionalProperties: false as const,
    },
  };
}
export const tools = [
  tool(
    "lookup_order",
    "Read order details for the customer associated with this ticket.",
    { orderId },
  ),
  tool("update_ticket", "Append a support note to the current ticket.", {
    note: textField("Support note.", 2000),
  }),
  tool(
    "request_refund",
    "Submit a refund for human review. Returns the recorded request, not a completed refund.",
    {
      orderId,
      amountCents: {
        type: "integer",
        minimum: 1,
        maximum: 1000000,
        description: "Requested amount in US cents.",
      },
      reason,
    },
  ),
  tool(
    "request_account_deletion",
    "Request deletion of the ticket customer's account. A human reviewer must decide.",
    { reason },
  ),
];
export function isObject(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input);
}
export function validationError(
  spec: (typeof tools)[number],
  args: unknown,
): string | undefined {
  if (!isObject(args)) return "Arguments must be an object.";
  const fields = spec.inputSchema.properties;
  if (Object.keys(args).some((key) => !Object.hasOwn(fields, key)))
    return "Unexpected argument.";
  for (const [key, field] of Object.entries(fields)) {
    if (!Object.hasOwn(args, key)) return `Missing argument: ${key}.`;
    const value = args[key];
    if (field.type === "integer") {
      if (
        typeof value !== "number" ||
        !Number.isSafeInteger(value) ||
        value < field.minimum! ||
        value > field.maximum!
      ) {
        return `Invalid integer: ${key}.`;
      }
    } else if (
      typeof value !== "string" ||
      value.length > field.maxLength! ||
      !new RegExp(field.pattern!).test(value) ||
      (key === "orderId" && value !== value.trim())
    ) {
      return `Invalid string: ${key}.`;
    }
  }
}
