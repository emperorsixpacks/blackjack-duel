export interface ChatMessage { role: 'system' | 'user' | 'assistant'; content: string }
/** Minimal LLM seam: messages in, text out. Swap for a fake in tests. */
export type ChatFn = (messages: ChatMessage[], opts?: { json?: boolean; maxTokens?: number }) => Promise<string>;

export interface GroqOptions {
  apiKey: string;
  model?: string;
  timeoutMs?: number;
  baseUrl?: string;
}

/** Groq's OpenAI-compatible chat completions endpoint. */
export function groqChat(o: GroqOptions): ChatFn {
  const url = `${o.baseUrl ?? 'https://api.groq.com/openai/v1'}/chat/completions`;
  return async (messages, opts = {}) => {
    const model = o.model ?? 'openai/gpt-oss-20b';
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${o.apiKey}` },
      signal: AbortSignal.timeout(o.timeoutMs ?? 3000),
      body: JSON.stringify({
        model,
        messages,
        temperature: 0.8,
        // gpt-oss models spend completion tokens on reasoning first; keep that small and leave room for the answer.
        max_tokens: (opts.maxTokens ?? 80) + (model.includes('gpt-oss') ? 150 : 0),
        ...(model.includes('gpt-oss') ? { reasoning_effort: 'low' } : {}),
        ...(opts.json ? { response_format: { type: 'json_object' } } : {}),
      }),
    });
    if (!res.ok) throw new Error(`Groq ${res.status}: ${(await res.text().catch(() => '')).slice(0, 200)}`);
    const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    const text = data.choices?.[0]?.message?.content;
    if (!text) throw new Error('Groq returned no content');
    return text;
  };
}

/** Builds a Groq chat function from GROQ_API_KEY / GROQ_MODEL, or null when no key is set. */
export function groqFromEnv(env: Record<string, string | undefined> = process.env): ChatFn | null {
  return env.GROQ_API_KEY ? groqChat({ apiKey: env.GROQ_API_KEY, model: env.GROQ_MODEL }) : null;
}
