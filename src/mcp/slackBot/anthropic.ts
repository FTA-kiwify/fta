// src/mcp/slackBot/anthropic.ts
// Chamada mínima à API de mensagens da Anthropic (sem SDK extra).

export type AnthropicContent =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean };

export type AnthropicMessage = {
  role: "user" | "assistant";
  content: string | AnthropicContent[];
};

export type AnthropicTool = {
  name: string;
  description?: string;
  input_schema: Record<string, unknown>;
};

export type AnthropicResponse = {
  content: AnthropicContent[];
  stop_reason: string | null;
};

export type CallModel = (args: {
  system: string;
  messages: AnthropicMessage[];
  tools: AnthropicTool[];
}) => Promise<AnthropicResponse>;

export function anthropicCaller(): CallModel | null {
  const apiKey = process.env.ANTHROPIC_API_KEY;

  if (!apiKey) {
    return null;
  }

  const model = process.env.FTA_BOT_MODEL || "claude-sonnet-5-5";

  return async ({ system, messages, tools }) => {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model,
        max_tokens: 1500,
        system,
        messages,
        tools,
      }),
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`Anthropic API ${res.status}: ${body.slice(0, 300)}`);
    }

    return (await res.json()) as AnthropicResponse;
  };
}
