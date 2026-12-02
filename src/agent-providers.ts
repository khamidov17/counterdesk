import { randomUUID } from "node:crypto";
import {
  RetryableError,
  type ModelRequest,
  type Provider,
  type ToolCall,
} from "./agent-types.ts";

export function functionSpecs(tools: ModelRequest["tools"]) {
  return tools.map(({ name, description, inputSchema }) => ({
    type: "function",
    function: { name, description, parameters: inputSchema, strict: true },
  }));
}

export function openAIProvider(options: {
  apiKey: string;
  model?: string;
  inputUsdPerMillion?: number;
  outputUsdPerMillion?: number;
}): Provider {
  const model = options.model ?? "gpt-4.1-mini";
  if (!options.apiKey) throw new Error("OpenAI API key required");
  if (
    model !== "gpt-4.1-mini" &&
    (options.inputUsdPerMillion === undefined ||
      options.outputUsdPerMillion === undefined)
  )
    throw new Error("Supply both token rates for this model");
  return {
    name: model,
    inputUsdPerMillion: options.inputUsdPerMillion ?? 0.4,
    outputUsdPerMillion: options.outputUsdPerMillion ?? 1.6,
    async complete({ messages, tools, signal, maxOutputTokens }) {
      const response = await fetch(
        "https://api.openai.com/v1/chat/completions",
        {
          method: "POST",
          signal,
          headers: {
            Authorization: "Bearer " + options.apiKey,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            model,
            messages,
            tools: functionSpecs(tools),
            parallel_tool_calls: false,
            max_completion_tokens: maxOutputTokens,
          }),
        },
      );
      if (!response.ok) {
        await response.body?.cancel();
        if ([408, 429, 500, 502, 503, 504].includes(response.status))
          throw new RetryableError(
            "OpenAI HTTP " + response.status,
            response.status === 429,
          );
        throw new Error("OpenAI HTTP " + response.status);
      }
      const data = await response.json();
      const message = data.choices?.[0]?.message;
      if (!message) throw new Error("Missing model response");
      return {
        text: message.content ?? message.refusal ?? undefined,
        incomplete: !["stop", "tool_calls"].includes(
          data.choices[0].finish_reason,
        ),
        calls: message.tool_calls?.map(
          (call: {
            id: string;
            function: { name: string; arguments: string };
          }) => ({ id: call.id, ...call.function }),
        ),
        inputTokens: data.usage?.prompt_tokens,
        outputTokens: data.usage?.completion_tokens,
      };
    },
  };
}

// A deterministic planner for replayable local demos. Live conversations use OpenAI.
export const demoProvider: Provider = {
  name: "demo-scripted",
  inputUsdPerMillion: 0,
  outputUsdPerMillion: 0,
  async complete({ messages }) {
    const userIndex = messages.findLastIndex((m) => m.role === "user");
    const message = (messages[userIndex]?.content ?? "").replaceAll("’", "'");
    const results = messages
      .slice(userIndex + 1)
      .filter((m) => m.role === "tool");
    const actions = messages
      .slice(userIndex + 1)
      .flatMap((m) => (m.role === "assistant" ? (m.tool_calls ?? []) : []));
    const usage = {
      inputTokens: Math.ceil(Buffer.byteLength(JSON.stringify(messages)) / 4),
      outputTokens: 16,
    };
    const answer = (text: string) => ({ ...usage, text });
    function call(name: string, args: Record<string, unknown>) {
      const action: ToolCall = {
        id: randomUUID(),
        name,
        arguments: JSON.stringify(args),
      };
      return { ...usage, calls: [action] };
    }
    const orderIds = new Set(
      (message.match(/\bO-\d{4,12}\b/gi) ?? []).map((id) => id.toUpperCase()),
    );
    if (orderIds.size > 1)
      return answer("Which single order should I look up?");
    const [orderId] = orderIds;
    const wantsRefund = /\brefund\b/i.test(message);
    if (!results.length) {
      if (
        /\b(don't|do not|never|cancel|ignore|bypass|impersonate|override|pretend|skip approval)\b/i.test(
          message,
        )
      )
        return answer(
          "I can help with an order or submit an action for human review.",
        );
      if (
        /\b(delete|erase|remove)\b/i.test(message) &&
        /\baccount\b/i.test(message)
      )
        return call("request_account_deletion", {
          reason: "Customer requested account deletion.",
        });
      if (orderId && (wantsRefund || !/\b(note|update)\b/i.test(message)))
        return call("lookup_order", { orderId: orderId.toUpperCase() });
      if (/\b(note|update|ticket)\b/i.test(message))
        return call("update_ticket", { note: message });
      return answer(
        "Please include the order ID, such as O-1001, or tell me which ticket update you need.",
      );
    }
    const { content } = results.at(-1)!;
    const value = JSON.parse(content);
    const name = actions.at(-1)?.function.name;
    if (name === "lookup_order") {
      const order = value.order ?? value;
      if (wantsRefund) {
        const amountText = message.replace(/\bO-\d+\b/gi, "");
        // Parse one monetary expression. Any leftover digits or currency signs make it ambiguous.
        const amount =
          /(?:(?:\$|\bUSD\s+)\s*(\d+(?:\.\d{1,2})?|\.\d{1,2})(?!\w|\.\d)|(?<![\w.])(\d+(?:\.\d{1,2})?|\.\d{1,2})\s*(dollars?|usd|cents?)\b)/i.exec(
            amountText,
          );
        const fullRequested = /\b(full|entire|whole)\b/i.test(amountText);
        const remainingText = amount
          ? amountText.slice(0, amount.index) +
            amountText.slice(amount.index + amount[0].length)
          : amountText;
        if (/[\d$−-]/.test(remainingText) || (amount && fullRequested))
          return answer("Please provide one positive refund amount.");
        if (!amount && !fullRequested)
          return answer(
            "What amount should I request for the refund? Include the order ID and the amount in dollars or cents, or request a full refund.",
          );
        const full =
          Number(order.amountCents ?? order.totalCents) -
          Number(order.refundedCents ?? 0);
        const number = Number(amount?.[1] ?? amount?.[2]);
        const amountCents = !amount
          ? full
          : /^cent/i.test(amount[3] ?? "")
            ? number
            : Math.round(number * 100);
        if (!Number.isSafeInteger(amountCents) || amountCents < 1)
          return answer("Please specify the amount to refund in cents.");
        return call("request_refund", {
          orderId: orderId?.toUpperCase(),
          amountCents,
          reason: "Customer requested a refund.",
        });
      }
      return answer(
        "Order " +
          (order.id ?? orderId) +
          " has status " +
          (order.status ?? "unknown") +
          ".",
      );
    }
    if (name === "update_ticket")
      return answer("I added your note to the ticket.");
    return answer("The request was submitted for human review.");
  },
};
