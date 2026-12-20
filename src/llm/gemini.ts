import { randomId, type ProviderConfig, type ToolId } from "../domain";
import { fetchWithRetry, type RetryNotice } from "./retry";
import { readSse, safeJson } from "./sse";
import { assertOk, CacheUnsupportedError, ProviderHttpError, type CompletionRequest, type CompletionResult, type ImageGenerationResult, type LlmProvider, type ProviderEvent, type ProviderMessage, type ProviderRequest } from "./types";

interface GeminiPart { [key: string]: unknown }
interface GeminiContent { role: "user" | "model"; parts: GeminiPart[] }

function geminiMessages(messages: ProviderMessage[], memoryContext: string): GeminiContent[] {
  const result: GeminiContent[] = [];
  if (memoryContext) result.push({ role: "user", parts: [{ text: memoryContext }] });
  // Calls saved before signatures were captured cannot be replayed as
  // functionCall parts - Gemini 3.x rejects the whole turn with 400. Rendering
  // those as plain text keeps existing threads usable and keeps the information,
  // instead of leaving them permanently unanswerable.
  let lastCallWasReplayable = false;
  for (const message of messages) {
    if (message.role === "tool") {
      result.push(lastCallWasReplayable
        ? { role: "user", parts: [{ functionResponse: { name: message.toolName, response: { result: message.content } } }] }
        : { role: "user", parts: [{ text: `[${message.toolName ?? "ツール"}の結果] ${message.content}` }] });
      continue;
    }
    if (message.role === "assistant" && message.toolCalls.length > 0) {
      lastCallWasReplayable = message.toolCalls.every((call) => Boolean(call.thoughtSignature));
      if (lastCallWasReplayable) {
        result.push({
          role: "model",
          parts: [
            ...(message.content ? [{ text: message.content }] : []),
            ...message.toolCalls.map((call) => ({
              functionCall: { name: call.name, args: call.arguments },
              ...(call.thoughtSignature ? { thoughtSignature: call.thoughtSignature } : {}),
            })),
          ],
        });
      } else {
        const described = message.toolCalls.map((call) => `${call.name}(${JSON.stringify(call.arguments)})`).join(", ");
        result.push({
          role: "model",
          parts: [{ text: `${message.content ? `${message.content}\n` : ""}[ツール呼び出し: ${described}]` }],
        });
      }
      continue;
    }
    lastCallWasReplayable = false;
    const images = message.images ?? [];
    const parts: GeminiPart[] = [];
    if (message.content || images.length === 0) parts.push({ text: message.content });
    for (const image of images) {
      parts.push({ inlineData: { mimeType: image.mimeType, data: image.data } });
    }
    result.push({ role: message.role === "assistant" ? "model" : "user", parts });
  }
  return result;
}

function toolConfig(request: ProviderRequest): Record<string, unknown>[] {
  return [{
    functionDeclarations: request.tools.map((tool) => ({
      name: tool.id,
      description: tool.description,
      // Gemini's `parameters` field accepts only its restricted OpenAPI Schema.
      // `parametersJsonSchema` is the full JSON Schema field and preserves
      // constraints such as additionalProperties: false.
      parametersJsonSchema: tool.inputSchema,
    })),
  }];
}

function toolFields(request: ProviderRequest): Record<string, unknown> {
  return {
    tools: toolConfig(request),
    toolConfig: { functionCallingConfig: { mode: request.toolChoice === "none" ? "NONE" : "AUTO" } },
  };
}

function approxTokens(systemPrompt: string, contents: GeminiContent[]): number {
  return Math.floor((systemPrompt.length + JSON.stringify(contents).length) / 4);
}

/**
 * Models whose provider documents implicit caching only: explicit caching
 * (`caches.create` / `cachedContent`) is not among their supported actions.
 * The Gemini 4 series is the known case (the body's model definitions carry
 * `cache.explicit_supported: false` for it, on the strength of Google's own
 * docs and the Models API). Trying to create a cache for one is refused every
 * time, so the attempt itself is the bug: these models run on the implicit
 * cache alone, which needs no opt-in.
 */
export function explicitCacheUnsupportedForModel(model: string): boolean {
  return /(^|[^a-z0-9])gemini-4($|[^a-z0-9])/i.test(model);
}

/** Models this session learned refuse cache creation, whatever their name. */
const learnedCacheUnsupported = new Set<string>();

/** True when an error says the request's cache reference was the problem. */
function isCacheRefusal(status: number, responseBody: string): boolean {
  return (status === 400 || status === 403 || status === 404)
    && /cachedcontent/i.test(responseBody);
}

export class GeminiProvider implements LlmProvider {
  readonly supportsStructuredOutput = true;

  constructor(readonly config: ProviderConfig) {}

  private headers(): HeadersInit { return { "content-type": "application/json", "x-goog-api-key": this.config.apiKey }; }
  private api(path: string): string { return `${this.config.baseUrl.replace(/\/$/, "")}/${path.replace(/^\//, "")}`; }

  private async createCache(request: ProviderRequest, prefix: GeminiContent[]): Promise<string | null> {
    if (!this.config.geminiAutoCache || approxTokens(request.systemPrompt, prefix) < 1024 || prefix.length === 0) return null;
    if (explicitCacheUnsupportedForModel(request.model) || learnedCacheUnsupported.has(request.model)) {
      // Implicit caching still applies on the provider side; only the
      // explicit create is skipped, exactly as the body handles these models.
      console.log("[SAIVerse Lite][Gemini cache] model does not support explicit cache; implicit only", { model: request.model });
      return null;
    }
    try {
      const response = await fetch(this.api("cachedContents"), {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify({
          model: `models/${request.model}`,
          displayName: `saiverse-lite-${Date.now()}`,
          systemInstruction: { parts: [{ text: request.systemPrompt }] },
          contents: prefix,
          ...toolFields(request),
          ttl: "300s",
        }),
        signal: request.signal ?? null,
      });
      if (!response.ok) {
        const bodyText = await response.text().catch(() => "");
        if (isCacheRefusal(response.status, bodyText)) {
          // A model that refuses creation will refuse it every turn. Remember
          // it for the session instead of paying the doomed round-trip again.
          learnedCacheUnsupported.add(request.model);
          console.log("[SAIVerse Lite][Gemini cache] create refused as unsupported; implicit only from now on", { model: request.model, status: response.status });
        } else {
          console.log("[SAIVerse Lite][Gemini cache] create failed; inline fallback", { status: response.status });
        }
        return null;
      }
      const payload = await response.json() as { name?: string };
      if (!payload.name) return null;
      console.log("[SAIVerse Lite][Gemini cache] created", { name: payload.name, prefixMessages: prefix.length });
      return payload.name;
    } catch (error) {
      if (request.signal?.aborted) throw error;
      console.log("[SAIVerse Lite][Gemini cache] create failed; inline fallback", error);
      return null;
    }
  }

  private async deleteCache(name: string): Promise<void> {
    try {
      const response = await fetch(this.api(name), { method: "DELETE", headers: this.headers() });
      console.log("[SAIVerse Lite][Gemini cache] deleted", { name, status: response.status });
    } catch (error) {
      console.warn("[SAIVerse Lite][Gemini cache] delete failed; TTL limits the orphan", { name, error });
    }
  }

  async *stream(request: ProviderRequest): AsyncGenerator<ProviderEvent> {
    const contents = geminiMessages(request.messages, request.memoryContext);
    const prefix = contents.slice(0, -1);
    const cacheName = await this.createCache(request, prefix);
    // A request naming a cache is refused if it also sets system_instruction,
    // tools or tool_config: those live in the cache.
    const body: Record<string, unknown> = cacheName
      ? { contents: contents.slice(-1), cachedContent: cacheName }
      : { contents, ...toolFields(request), systemInstruction: { parts: [{ text: request.systemPrompt }] } };
    try {
      const response = await fetchWithRetry(this.api(`models/${encodeURIComponent(request.model)}:streamGenerateContent?alt=sse`), {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify(body),
        signal: request.signal ?? null,
      }, request.onRetry ? { onRetry: request.onRetry } : undefined);
      try {
        await assertOk(response, this.config.label, request.model);
      } catch (error) {
        // A rejection of the cache reference is a capability mismatch, not a
        // transient failure: reclassify it so the chat layer can name it,
        // instead of the generic error the retry ladder ends in.
        if (cacheName && error instanceof ProviderHttpError && isCacheRefusal(error.status, error.responseBody)) {
          learnedCacheUnsupported.add(request.model);
          throw new CacheUnsupportedError(this.config.label, request.model, error);
        }
        throw error;
      }
      for await (const event of readSse(response)) {
        const parsed = safeJson(event.data);
        if (!parsed) continue;
        const candidates = Array.isArray(parsed.candidates) ? parsed.candidates : [];
        for (const candidate of candidates) {
          const content = (candidate as Record<string, unknown>).content as Record<string, unknown> | undefined;
          const parts = Array.isArray(content?.parts) ? content.parts : [];
          for (const partValue of parts) {
            const part = partValue as Record<string, unknown>;
            if (typeof part.text === "string" && part.text) yield { type: "text", text: part.text };
            const fn = part.functionCall as Record<string, unknown> | undefined;
            if (fn && typeof fn.name === "string") {
              // Gemini 3.x demands this token back when the call is replayed;
              // dropping it here is what fails the *next* request, not this one.
              const signature = part.thoughtSignature ?? part.thought_signature;
              yield {
                type: "tool-call",
                call: {
                  id: `gemini_${randomId()}`,
                  name: fn.name as ToolId,
                  arguments: typeof fn.args === "object" && fn.args !== null ? fn.args as Record<string, unknown> : {},
                  ...(typeof signature === "string" && signature ? { thoughtSignature: signature } : {}),
                },
              };
            }
          }
        }
        const usage = parsed.usageMetadata as Record<string, unknown> | undefined;
        if (usage) {
          yield {
            type: "usage",
            inputTokens: Number(usage.promptTokenCount ?? 0),
            outputTokens: Number(usage.candidatesTokenCount ?? 0),
            cachedTokens: Number(usage.cachedContentTokenCount ?? 0),
          };
        }
      }
    } finally {
      if (cacheName) await this.deleteCache(cacheName);
    }
  }

  async complete(request: CompletionRequest): Promise<CompletionResult> {
    const generationConfig: Record<string, unknown> = {};
    if (request.maxOutputTokens !== undefined) generationConfig.maxOutputTokens = request.maxOutputTokens;
    if (request.responseSchema) {
      generationConfig.responseMimeType = "application/json";
      // Full JSON Schema, as parametersJsonSchema is for tools.
      generationConfig.responseJsonSchema = request.responseSchema;
    }
    const body: Record<string, unknown> = {
      contents: geminiMessages(request.messages, request.memoryContext),
      generationConfig,
    };
    if (request.systemPrompt) body.systemInstruction = { parts: [{ text: request.systemPrompt }] };
    const response = await fetchWithRetry(this.api(`models/${encodeURIComponent(request.model)}:generateContent`), {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify(body),
      signal: request.signal ?? null,
    }, request.onRetry ? { onRetry: request.onRetry } : undefined);
    await assertOk(response, this.config.label, request.model);
    const payload = await response.json() as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string; thought?: boolean }> } }>;
      usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number; cachedContentTokenCount?: number };
    };
    const parts = payload.candidates?.[0]?.content?.parts ?? [];
    return {
      text: parts.filter((part) => !part.thought).map((part) => part.text ?? "").join(""),
      inputTokens: Number(payload.usageMetadata?.promptTokenCount ?? 0),
      outputTokens: Number(payload.usageMetadata?.candidatesTokenCount ?? 0),
      cachedTokens: Number(payload.usageMetadata?.cachedContentTokenCount ?? 0),
    };
  }

  async generateImage(prompt: string, signal?: AbortSignal, onRetry?: RetryNotice): Promise<ImageGenerationResult> {
    const response = await fetchWithRetry(this.api(`models/${encodeURIComponent(this.config.imageModel)}:generateContent`), {
      method: "POST",
      headers: this.headers(),
      body: JSON.stringify({
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        generationConfig: { responseModalities: ["TEXT", "IMAGE"] },
      }),
      signal: signal ?? null,
    }, onRetry ? { onRetry } : undefined);
    await assertOk(response, this.config.label, this.config.imageModel);
    const payload = await response.json() as { candidates?: Array<{ content?: { parts?: Array<{ inlineData?: { data?: string; mimeType?: string }; text?: string }> } }> };
    const parts = payload.candidates?.[0]?.content?.parts ?? [];
    const image = parts.find((part) => part.inlineData?.data)?.inlineData;
    if (!image?.data) throw new Error("Gemini 画像生成レスポンスに画像がありません");
    return {
      dataUrl: `data:${image.mimeType ?? "image/png"};base64,${image.data}`,
      revisedPrompt: parts.map((part) => part.text ?? "").join("").trim() || null,
    };
  }
}
