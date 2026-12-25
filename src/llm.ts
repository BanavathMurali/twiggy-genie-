import { config } from "./config.js";

export interface ToolCall { id: string; type: "function"; function: { name: string; arguments: string }; [extra: string]: unknown }
export interface Message { role: "system" | "user" | "assistant" | "tool"; content: string | null; tool_calls?: ToolCall[]; tool_call_id?: string }
export interface Usage { input: number; output: number }

/** One streaming call to any OpenAI-compatible chat endpoint (Gemini, Groq, OpenRouter...). */
export async function streamChat(messages: Message[], tools: unknown[], onText: (delta: string) => void) {
  const res = await fetch(`${config.llm.baseUrl}/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${config.llm.apiKey}` },
    body: JSON.stringify({ model: config.llm.model, messages, tools, stream: true, stream_options: { include_usage: true } }),
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok || !res.body) throw new Error(`LLM returned ${res.status}: ${(await res.text()).slice(0, 300)}`);

  let text = "";
  const calls: ToolCall[] = [];
  const usage: Usage = { input: 0, output: 0 };
  const handle = (line: string) => {
    if (!line.startsWith("data:")) return;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") return;
    const chunk = JSON.parse(data);
    if (chunk.error) throw new Error(`LLM stream error: ${JSON.stringify(chunk.error).slice(0, 300)}`);
    if (chunk.usage) {
      usage.input = chunk.usage.prompt_tokens ?? usage.input;
      usage.output = chunk.usage.completion_tokens ?? usage.output;
    }
    const delta = chunk.choices?.[0]?.delta;
    if (delta?.content) {
      text += delta.content;
      onText(delta.content);
    }
    for (const part of delta?.tool_calls ?? []) {
      // Some providers omit the index and send each call whole.
      const at = part.index ?? (part.id ? calls.length : Math.max(0, calls.length - 1));
      const { index: _index, function: fn, ...extra } = part;
      const call = (calls[at] ??= { id: "", type: "function", function: { name: "", arguments: "" } });
      for (const [k, v] of Object.entries(extra)) if (v) call[k] = v; // keeps Gemini's extra_content thought signature
      if (fn?.name) call.function.name = fn.name;
      if (fn?.arguments) call.function.arguments += fn.arguments;
    }
  };
  let buffer = "";
  const decoder = new TextDecoder();
  for await (const bytes of res.body) {
    buffer += decoder.decode(bytes, { stream: true });
    const lines = buffer.split("\n");
    buffer = lines.pop()!;
    for (const line of lines) handle(line);
  }
  handle(buffer);
  const toolCalls = calls.filter(Boolean);
  toolCalls.forEach((c, i) => (c.id ||= `call_${Date.now()}_${i}`));
  return { text, toolCalls, usage };
}
