/**
 * Cixy text completion for PersonalContentBot. Free providers first, Anthropic last.
 *
 * Plain fetch, no SDK. This module only returns text. Nothing in this repo uses
 * Anthropic tool calling or vision; those would stay on Anthropic.
 *
 * Order (a provider whose env vars are missing is skipped):
 *   1. Cloudflare AI   CLOUDFLARE_AI_ACCOUNT_ID
 *                      + CLOUDFLARE_AI_API_TOKEN     15s
 *   2. Gemini          GEMINI_API_KEY               15s
 *   3. OpenRouter      OPENROUTER_API_KEY            6s
 *   4. Groq            GROQ_API_KEY                  6s
 *   5. Anthropic       ANTHROPIC_API_KEY            12s
 *
 * A 429 or a billing error benches that provider for 60 seconds. A timeout
 * does not. If every configured provider is benched, the call tries them
 * anyway so one slow round cannot blank chat for a minute. Auth errors,
 * 5xx, network errors, empty replies, and rejected JSON fail over without
 * a bench. `sensitive: true` skips the free providers and calls Anthropic only.
 * Free providers use `systemFree` when it is set. Anthropic always uses `system`.
 */

export const CIXY_LLM_ORDER = [
  "cloudflare",
  "gemini",
  "openrouter",
  "groq",
  "anthropic",
] as const;

export type CixyLlmProvider = (typeof CIXY_LLM_ORDER)[number];

export const CIXY_LLM_DEFAULT_MODELS: Record<CixyLlmProvider, string> = {
  gemini: "gemini-2.5-flash-lite",
  cloudflare: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
  openrouter: "google/gemma-4-31b-it:free",
  groq: "llama-3.3-70b-versatile",
  anthropic: "claude-sonnet-4-5",
};

/** Per-provider HTTP timeout. The sum stays under the 60s chat route limit. */
export const CIXY_LLM_TIMEOUT_MS: Record<CixyLlmProvider, number> = {
  cloudflare: 15_000,
  gemini: 15_000,
  openrouter: 6_000,
  groq: 6_000,
  anthropic: 12_000,
};

/** Chat route must be at least this many seconds. Script generation runs inside the 300s jobs route. */
export const CIXY_LLM_ROUTE_MAX_SECONDS = 60;

/**
 * Free models get a shorter system prompt only when the full one is longer than this.
 * PersonalContentBot's Cixy prompt is about 2,400 characters, so they receive the full persona.
 */
export const CIXY_FREE_PROMPT_LIMIT = 4_000;

/** Env vars this module reads. Model overrides are optional. */
export const CIXY_LLM_ENV_KEYS = [
  "GEMINI_API_KEY",
  "GEMINI_MODEL",
  "CLOUDFLARE_AI_ACCOUNT_ID",
  "CLOUDFLARE_AI_API_TOKEN",
  "CLOUDFLARE_AI_MODEL",
  "OPENROUTER_API_KEY",
  "OPENROUTER_MODEL",
  "GROQ_API_KEY",
  "GROQ_MODEL",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_MODEL",
  "AI_MODEL",
] as const;

/** How long a rate-limited or billed-out provider stays benched. Timeouts do not bench. */
export const CIXY_LLM_BENCH_MS = 60_000;

const DEFAULT_MAX_TOKENS = 1024;
const MAX_TOKENS_CAP = 4096;

export type CixyLlmMessage = {
  role: "user" | "assistant";
  content: string;
};

export type CixyCompleteInput = {
  system?: string;
  messages: ReadonlyArray<CixyLlmMessage>;
  maxTokens?: number;
  temperature?: number;
  /**
   * Shorter system prompt for the free providers. Anthropic still receives
   * `system`. Omit this and every provider sees `system`.
   */
  systemFree?: string;
  /** Wallet, payment, bank, trading, or account data. Anthropic only. */
  sensitive?: boolean;
  /**
   * Anthropic model for this call. Wins over ANTHROPIC_MODEL.
   * Chat passes claude-sonnet-5 unless ANTHROPIC_MODEL is set.
   * Scripts pass scriptModel() (claude-sonnet-4-5 unless ANTHROPIC_MODEL is set).
   */
  anthropicModel?: string;
  /**
   * When set, a reply that returns false is treated as a failed provider
   * (no bench) and the chain tries the next one. Used to reject script JSON
   * that is missing or the wrong shape, including fenced JSON that does not parse.
   */
  accept?: (text: string) => boolean;
};

export type CixyCompleteResult = {
  text: string;
  provider: CixyLlmProvider;
  model: string;
};

export class CixyLlmError extends Error {
  readonly status: number | null;
  readonly billing: boolean;
  readonly provider: CixyLlmProvider | null;

  constructor(
    message = "Cixy could not answer.",
    status: number | null = null,
    billing = false,
    provider: CixyLlmProvider | null = null,
  ) {
    super(message);
    this.name = "CixyLlmError";
    this.status = status;
    this.billing = billing;
    this.provider = provider;
  }
}

type FailKind =
  | "rate_limit"
  | "quota"
  | "auth"
  | "server"
  | "timeout"
  | "network"
  | "empty"
  | "other";

class ProviderFailure extends Error {
  readonly kind: FailKind;
  readonly status: number;

  constructor(kind: FailKind, status: number) {
    super(kind);
    this.name = "ProviderFailure";
    this.kind = kind;
    this.status = status;
  }
}

type ChatTurn = { role: "user" | "assistant"; content: string };

type Prepared = {
  system?: string;
  systemFree?: string;
  messages: ChatTurn[];
  maxTokens: number;
  temperature?: number;
};

type ReadyProvider = {
  id: CixyLlmProvider;
  model: string;
  complete: (input: Prepared) => Promise<string>;
};

const benchedUntil = new Map<CixyLlmProvider, number>();

/** Test hook. Production calls do not need this. */
export function resetCixyLlmBench(): void {
  benchedUntil.clear();
}

/**
 * True when at least one provider has the env vars it needs.
 * Does not reveal which, and never returns a key.
 */
export function cixyLlmConfigured(): boolean {
  return readyProviders(false).length > 0;
}

/**
 * Free providers receive `short` only when `full` is very long.
 * A short persona is returned unchanged so the rules stay intact.
 */
export function systemForFreeModels(full: string, short: string): string {
  const text = full.trim();
  if (text.length <= CIXY_FREE_PROMPT_LIMIT) return text;
  const trimmed = short.trim();
  return trimmed.length > 0 ? trimmed : text;
}

/**
 * Anthropic model id. ANTHROPIC_MODEL wins over AI_MODEL; both are trimmed.
 * Empty or whitespace-only values fall through to this repo's script default.
 */
export function resolveCixyAnthropicModel(): string {
  return modelId(
    readEnv("ANTHROPIC_MODEL") ?? readEnv("AI_MODEL"),
    CIXY_LLM_DEFAULT_MODELS.anthropic,
    /^[A-Za-z0-9._-]{1,80}$/,
  );
}

const PRIVATE_CARD = /(?:^|\D)(?:\d[ -]?){13,19}(?!\d)/;
const PRIVATE_IBAN = /\b[A-Z]{2}\d{2}[A-Z0-9]{11,30}\b/;
const PRIVATE_ACCOUNT =
  /\b(?:bank\s+account|account\s+number|card\s+number|routing\s+number|trading\s+account|brokerage\s+account)\b[^.\n]{0,48}\d{4,}/i;
const PRIVATE_BALANCE =
  /\b(?:wallet\s+)?balance\s*(?:is|of|:)\s*[$€£]?\s*\d/i;
const PRIVATE_SECRET =
  /\b(?:apx_(?:live|test)_[A-Za-z0-9]{8,}|sk-(?:ant|live|test)-[A-Za-z0-9]{8,})/;

/**
 * True when the chat itself includes wallet, payment, bank, trading, or account data.
 * A public price such as "800 Ixis" is not private. This app does not attach
 * Wallet balances or account records to the request.
 */
export function cixyTranscriptIsSensitive(
  messages: ReadonlyArray<{ content: string }>,
): boolean {
  return messages.some((message) => {
    const text = message.content;
    return (
      PRIVATE_CARD.test(text) ||
      PRIVATE_IBAN.test(text) ||
      PRIVATE_ACCOUNT.test(text) ||
      PRIVATE_BALANCE.test(text) ||
      PRIVATE_SECRET.test(text)
    );
  });
}

/** Drop a surrounding ``` or ```json fence so JSON.parse can see the object. */
export function stripCodeFences(text: string): string {
  const trimmed = text.trim();
  const fenced = trimmed.match(/^```(?:json|JSON)?[ \t]*\r?\n?([\s\S]*?)\r?\n?```$/);
  return (fenced?.[1] ?? trimmed).trim();
}

/** Fence-stripped JSON object, or null when the reply is not an object. */
export function extractJsonObject(text: string): Record<string, unknown> | null {
  const stripped = stripCodeFences(text);
  const start = stripped.indexOf("{");
  const end = stripped.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const parsed = JSON.parse(stripped.slice(start, end + 1)) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

export async function cixyComplete(
  input: CixyCompleteInput,
): Promise<CixyCompleteResult> {
  const prepared = prepare(input);
  const sensitive = input.sensitive === true;
  const providers = readyProviders(sensitive, input.anthropicModel);
  if (providers.length === 0) {
    throw new CixyLlmError();
  }

  const now = Date.now();
  const unbenched = providers.filter((provider) => sensitive || !isBenched(provider.id, now));
  const lineup = unbenched.length > 0 ? unbenched : providers;
  let lastStatus: number | null = null;
  let lastProvider: CixyLlmProvider | null = null;
  let billing = false;

  for (const provider of lineup) {
    try {
      const text = await provider.complete(prepared);
      if (input.accept && !input.accept(text)) {
        throw new ProviderFailure("other", 200);
      }
      logEvent({
        msg: "cixy_llm_answered",
        provider: provider.id,
        model: provider.model,
        sensitive,
      });
      return { text, provider: provider.id, model: provider.model };
    } catch (error) {
      const failure = asFailure(error);
      lastProvider = provider.id;
      lastStatus = failure.status > 0 ? failure.status : lastStatus;
      if (failure.kind === "quota") billing = true;
      if (failure.kind === "rate_limit" || failure.kind === "quota") {
        benchedUntil.set(provider.id, Date.now() + CIXY_LLM_BENCH_MS);
      }
      logEvent({
        msg: "cixy_llm_failover",
        provider: provider.id,
        status: failure.status,
        kind: failure.kind,
        sensitive,
      });
    }
  }

  throw new CixyLlmError(
    billing ? "Your credit balance is too low." : "Cixy could not answer.",
    lastStatus,
    billing,
    lastProvider,
  );
}

function prepare(input: CixyCompleteInput): Prepared {
  const messages: ChatTurn[] = [];
  for (const message of input.messages ?? []) {
    if (message.role !== "user" && message.role !== "assistant") continue;
    const content = typeof message.content === "string" ? message.content.trim() : "";
    if (!content) continue;
    messages.push({ role: message.role, content });
  }

  const last = messages[messages.length - 1];
  if (!last || last.role !== "user") {
    throw new CixyLlmError();
  }

  const system = input.system?.trim();
  const systemFree = input.systemFree?.trim();
  const temperature = clampTemperature(input.temperature);
  return {
    ...(system ? { system } : {}),
    ...(systemFree ? { systemFree } : {}),
    messages,
    maxTokens: clampMaxTokens(input.maxTokens),
    ...(temperature === undefined ? {} : { temperature }),
  };
}

function providerView(input: Prepared, free: boolean): Prepared {
  if (!free) return input;
  const system = input.systemFree?.trim() || input.system;
  return { ...input, ...(system ? { system } : {}) };
}

function clampMaxTokens(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return DEFAULT_MAX_TOKENS;
  }
  return Math.min(MAX_TOKENS_CAP, Math.max(1, Math.floor(value)));
}

function clampTemperature(value: number | undefined): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
  if (value < 0 || value > 2) return undefined;
  return value;
}

function readyProviders(sensitive: boolean, anthropicModel?: string): ReadyProvider[] {
  const providers = [
    readyCloudflare(),
    readyGemini(),
    readyOpenRouter(),
    readyGroq(),
    readyAnthropic(anthropicModel),
  ].filter((provider): provider is ReadyProvider => provider !== null);

  if (!sensitive) return providers;
  return providers.filter((provider) => provider.id === "anthropic");
}

function readyGemini(): ReadyProvider | null {
  const apiKey = readEnv("GEMINI_API_KEY");
  if (!apiKey) return null;
  const model = modelId(
    readEnv("GEMINI_MODEL"),
    CIXY_LLM_DEFAULT_MODELS.gemini,
    /^[A-Za-z0-9._-]{1,80}$/,
  );
  return {
    id: "gemini",
    model,
    complete: async (input) => {
      const view = providerView(input, true);
      const { json } = await postJson(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
        { "x-goog-api-key": apiKey },
        {
          ...(view.system
            ? { system_instruction: { parts: [{ text: view.system }] } }
            : {}),
          contents: geminiContents(view.messages),
          generationConfig: {
            maxOutputTokens: view.maxTokens,
            ...(view.temperature === undefined ? {} : { temperature: view.temperature }),
          },
        },
        CIXY_LLM_TIMEOUT_MS.gemini,
      );
      return requireText(geminiText(json));
    },
  };
}

function readyCloudflare(): ReadyProvider | null {
  const accountId = readEnv("CLOUDFLARE_AI_ACCOUNT_ID");
  const apiToken = readEnv("CLOUDFLARE_AI_API_TOKEN");
  if (!accountId || !apiToken) return null;
  if (!/^[A-Za-z0-9]{16,64}$/.test(accountId)) return null;
  const model = modelId(
    readEnv("CLOUDFLARE_AI_MODEL"),
    CIXY_LLM_DEFAULT_MODELS.cloudflare,
    /^@[A-Za-z0-9._/-]{1,120}$/,
  );
  return {
    id: "cloudflare",
    model,
    complete: async (input) => {
      const view = providerView(input, true);
      const { json, sample } = await postJson(
        `https://api.cloudflare.com/client/v4/accounts/${accountId}/ai/run/${model}`,
        { authorization: `Bearer ${apiToken}` },
        {
          messages: openAiMessages(view.system, view.messages),
          max_tokens: view.maxTokens,
          ...(view.temperature === undefined ? {} : { temperature: view.temperature }),
        },
        CIXY_LLM_TIMEOUT_MS.cloudflare,
      );
      if (isRecord(json) && json.success === false) {
        throw new ProviderFailure(kindFrom(200, sample), 200);
      }
      return requireText(cloudflareText(json));
    },
  };
}

function readyOpenRouter(): ReadyProvider | null {
  const apiKey = readEnv("OPENROUTER_API_KEY");
  if (!apiKey) return null;
  const model = modelId(
    readEnv("OPENROUTER_MODEL"),
    CIXY_LLM_DEFAULT_MODELS.openrouter,
    /^[A-Za-z0-9._:@/-]{1,120}$/,
  );
  return {
    id: "openrouter",
    model,
    complete: (input) =>
      openAiComplete(
        "https://openrouter.ai/api/v1/chat/completions",
        {
          authorization: `Bearer ${apiKey}`,
          "http-referer": "https://personalcontentbot.vercel.app",
          "x-title": "Cixy",
        },
        model,
        providerView(input, true),
        CIXY_LLM_TIMEOUT_MS.openrouter,
      ),
  };
}

function readyGroq(): ReadyProvider | null {
  const apiKey = readEnv("GROQ_API_KEY");
  if (!apiKey) return null;
  const model = modelId(
    readEnv("GROQ_MODEL"),
    CIXY_LLM_DEFAULT_MODELS.groq,
    /^[A-Za-z0-9._-]{1,80}$/,
  );
  return {
    id: "groq",
    model,
    complete: (input) =>
      openAiComplete(
        "https://api.groq.com/openai/v1/chat/completions",
        { authorization: `Bearer ${apiKey}` },
        model,
        providerView(input, true),
        CIXY_LLM_TIMEOUT_MS.groq,
      ),
  };
}

function readyAnthropic(override?: string): ReadyProvider | null {
  const apiKey = readEnv("ANTHROPIC_API_KEY");
  if (!apiKey) return null;
  const model = modelId(
    override?.trim() || readEnv("ANTHROPIC_MODEL") || readEnv("AI_MODEL"),
    CIXY_LLM_DEFAULT_MODELS.anthropic,
    /^[A-Za-z0-9._-]{1,80}$/,
  );
  return {
    id: "anthropic",
    model,
    complete: async (input) => {
      const { json } = await postJson(
        "https://api.anthropic.com/v1/messages",
        {
          "x-api-key": apiKey,
          "anthropic-version": "2023-06-01",
        },
        {
          model,
          max_tokens: input.maxTokens,
          ...(input.temperature === undefined ? {} : { temperature: input.temperature }),
          ...(input.system ? { system: input.system } : {}),
          messages: input.messages.map((message) => ({
            role: message.role,
            content: message.content,
          })),
        },
        CIXY_LLM_TIMEOUT_MS.anthropic,
      );
      return requireText(anthropicText(json));
    },
  };
}

async function openAiComplete(
  url: string,
  headers: Record<string, string>,
  model: string,
  input: Prepared,
  timeoutMs: number,
): Promise<string> {
  const { json } = await postJson(
    url,
    headers,
    {
      model,
      max_tokens: input.maxTokens,
      ...(input.temperature === undefined ? {} : { temperature: input.temperature }),
      messages: openAiMessages(input.system, input.messages),
    },
    timeoutMs,
  );
  return requireText(openAiText(json));
}

function openAiMessages(
  system: string | undefined,
  messages: readonly ChatTurn[],
): Array<{ role: string; content: string }> {
  const out: Array<{ role: string; content: string }> = [];
  if (system) out.push({ role: "system", content: system });
  for (const message of messages) {
    out.push({ role: message.role, content: message.content });
  }
  return out;
}

function geminiContents(
  messages: readonly ChatTurn[],
): Array<{ role: "user" | "model"; parts: Array<{ text: string }> }> {
  const contents: Array<{
    role: "user" | "model";
    parts: Array<{ text: string }>;
  }> = [];
  for (const message of messages) {
    const role = message.role === "assistant" ? "model" : "user";
    const last = contents[contents.length - 1];
    if (last && last.role === role) {
      const part = last.parts[0];
      if (part) part.text = `${part.text}\n\n${message.content}`;
      continue;
    }
    contents.push({ role, parts: [{ text: message.content }] });
  }
  return contents;
}

async function postJson(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  timeoutMs: number,
): Promise<{ json: unknown; sample: string }> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...headers,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const timedOut =
      error instanceof Error &&
      (error.name === "AbortError" || error.name === "TimeoutError");
    throw new ProviderFailure(timedOut ? "timeout" : "network", 0);
  }

  const raw = await response.text();
  const sample = raw.slice(0, 800).toLowerCase();
  let json: unknown = null;
  if (raw) {
    try {
      json = JSON.parse(raw) as unknown;
    } catch {
      json = null;
    }
  }

  if (!response.ok) {
    throw new ProviderFailure(kindFrom(response.status, sample), response.status);
  }

  return { json, sample };
}

function requireText(text: string | null): string {
  if (!text) throw new ProviderFailure("empty", 200);
  return text;
}

const QUOTA_RE =
  /quota|billing|insufficient[_\s-]?credit|resource_exhausted|payment required|credit balance|out of credits|exceeded your current quota/;
const RATE_RE = /rate[\s_-]?limit|too many requests/;

function kindFrom(status: number, sample: string): FailKind {
  if (status === 429) return "rate_limit";
  if (status === 402 || QUOTA_RE.test(sample)) return "quota";
  if (RATE_RE.test(sample)) return "rate_limit";
  if (status === 401 || status === 403) return "auth";
  if (status === 408 || status >= 500) return "server";
  return "other";
}

function asFailure(error: unknown): { kind: FailKind; status: number } {
  if (error instanceof ProviderFailure) {
    return { kind: error.kind, status: error.status };
  }
  if (
    error instanceof Error &&
    (error.name === "AbortError" || error.name === "TimeoutError")
  ) {
    return { kind: "timeout", status: 0 };
  }
  return { kind: "network", status: 0 };
}

function isBenched(id: CixyLlmProvider, now: number): boolean {
  const until = benchedUntil.get(id);
  if (until === undefined) return false;
  if (until <= now) {
    benchedUntil.delete(id);
    return false;
  }
  return true;
}

function readEnv(name: string): string | undefined {
  const value = process.env[name]?.trim();
  return value ? value : undefined;
}

function modelId(
  override: string | undefined,
  fallback: string,
  pattern: RegExp,
): string {
  if (override && pattern.test(override)) return override;
  return fallback;
}

function logEvent(event: {
  msg: string;
  provider: string;
  model?: string;
  status?: number;
  kind?: string;
  sensitive: boolean;
}): void {
  console.info(JSON.stringify(event));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function geminiText(payload: unknown): string | null {
  if (!isRecord(payload) || !Array.isArray(payload.candidates)) return null;
  const first = payload.candidates[0];
  if (!isRecord(first) || !isRecord(first.content)) return null;
  if (!Array.isArray(first.content.parts)) return null;
  const texts: string[] = [];
  for (const part of first.content.parts) {
    if (!isRecord(part) || part.thought === true) continue;
    if (typeof part.text === "string" && part.text.trim()) texts.push(part.text);
  }
  const joined = texts.join("").trim();
  return joined.length > 0 ? joined : null;
}

function openAiText(payload: unknown): string | null {
  if (!isRecord(payload) || !Array.isArray(payload.choices)) return null;
  const first = payload.choices[0];
  if (!isRecord(first) || !isRecord(first.message)) return null;
  const content = first.message.content;
  if (typeof content === "string") {
    const text = content.trim();
    return text.length > 0 ? text : null;
  }
  if (!Array.isArray(content)) return null;
  const texts: string[] = [];
  for (const part of content) {
    if (isRecord(part) && typeof part.text === "string" && part.text.trim()) {
      texts.push(part.text);
    }
  }
  const joined = texts.join("").trim();
  return joined.length > 0 ? joined : null;
}

function anthropicText(payload: unknown): string | null {
  if (!isRecord(payload) || !Array.isArray(payload.content)) return null;
  const texts: string[] = [];
  for (const block of payload.content) {
    if (!isRecord(block) || block.type !== "text") continue;
    if (typeof block.text === "string" && block.text.trim()) texts.push(block.text);
  }
  const joined = texts.join("").trim();
  return joined.length > 0 ? joined : null;
}

function cloudflareText(payload: unknown): string | null {
  if (!isRecord(payload) || payload.success === false) return null;
  const result = payload.result;
  if (typeof result === "string") {
    const text = result.trim();
    return text.length > 0 ? text : null;
  }
  if (!isRecord(result)) return null;
  if (typeof result.response === "string" && result.response.trim()) {
    return result.response.trim();
  }
  return openAiText(result);
}
