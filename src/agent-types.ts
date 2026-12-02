export interface Tool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface ToolClient {
  listTools(signal: AbortSignal): Promise<Tool[]>;
  callTool(
    name: string,
    args: Record<string, unknown>,
    signal: AbortSignal,
    requestId: string,
  ): Promise<unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  arguments: string;
}

export type Message =
  | { role: "system" | "user"; content: string }
  | {
      role: "assistant";
      content: string | null;
      tool_calls?: {
        id: string;
        type: "function";
        function: { name: string; arguments: string };
      }[];
    }
  | { role: "tool"; tool_call_id: string; content: string };

export interface ModelRequest {
  messages: Message[];
  tools: Tool[];
  signal: AbortSignal;
  maxOutputTokens: number;
}

export interface Provider {
  name: string;
  inputUsdPerMillion: number;
  outputUsdPerMillion: number;
  complete(
    request: ModelRequest,
  ): Promise<{
    text?: string;
    calls?: ToolCall[];
    incomplete?: boolean;
    inputTokens: number;
    outputTokens: number;
  }>;
}

export class RetryableError extends Error {
  // Only a provider's explicit rejection can release a preauthorized charge.
  unbilled: boolean;
  constructor(message: string, unbilled = false) {
    super(message);
    this.name = "RetryableError";
    this.unbilled = unbilled;
  }
}

export interface AgentEvent {
  name: string;
  startTime: number;
  endTime: number;
  attributes: Record<string, string | number | boolean>;
}
