import { describe, it, expect, beforeEach, afterEach } from "@jest/globals";
import { readFileSync } from "node:fs";
import {
  CIXY_FREE_PROMPT_LIMIT,
  CIXY_LLM_BENCH_MS,
  CIXY_LLM_DEFAULT_MODELS,
  CIXY_LLM_ENV_KEYS,
  CIXY_LLM_ORDER,
  CIXY_LLM_ROUTE_MAX_SECONDS,
  CIXY_LLM_TIMEOUT_MS,
  CixyLlmError,
  cixyComplete,
  cixyTranscriptIsSensitive,
  extractJsonObject,
  resetCixyLlmBench,
  stripCodeFences,
  systemForFreeModels,
  type CixyLlmProvider,
} from "@/lib/ai/cixy-llm";
import { CIXY_FREE_SYSTEM_PROMPT, CIXY_SYSTEM_PROMPT } from "@/lib/cixy-persona";
import { generateScriptWithSource } from "@/lib/script";

const SECRET_KEY = "test-provider-key";
const USER_TEXT = "USER_MESSAGE_SHOULD_NOT_BE_LOGGED";

const originalFetch = global.fetch;
const originalNow = Date.now;

function clearLlmEnv(): void {
  for (const key of CIXY_LLM_ENV_KEYS) delete process.env[key];
  resetCixyLlmBench();
}

function enable(ids: readonly CixyLlmProvider[]): void {
  if (ids.includes("gemini")) process.env.GEMINI_API_KEY = SECRET_KEY;
  if (ids.includes("groq")) process.env.GROQ_API_KEY = SECRET_KEY;
  if (ids.includes("openrouter")) process.env.OPENROUTER_API_KEY = SECRET_KEY;
  if (ids.includes("cloudflare")) {
    process.env.CLOUDFLARE_AI_ACCOUNT_ID = "a".repeat(32);
    process.env.CLOUDFLARE_AI_API_TOKEN = SECRET_KEY;
  }
  if (ids.includes("anthropic")) process.env.ANTHROPIC_API_KEY = SECRET_KEY;
}

function providerOf(url: string): CixyLlmProvider | "unknown" {
  if (url.includes("generativelanguage.googleapis.com")) return "gemini";
  if (url.includes("api.groq.com")) return "groq";
  if (url.includes("openrouter.ai")) return "openrouter";
  if (url.includes("api.cloudflare.com")) return "cloudflare";
  if (url.includes("api.anthropic.com")) return "anthropic";
  return "unknown";
}

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function okFor(id: CixyLlmProvider, text: string): Response {
  if (id === "gemini") {
    return jsonResponse(200, {
      candidates: [{ content: { parts: [{ thought: true, text: "hidden" }, { text }] } }],
    });
  }
  if (id === "anthropic") {
    return jsonResponse(200, { content: [{ type: "text", text }] });
  }
  if (id === "cloudflare") {
    return jsonResponse(200, { success: true, result: { response: text } });
  }
  return jsonResponse(200, { choices: [{ message: { content: text } }] });
}

type Step = { status: number; body?: unknown } | { text: string } | "timeout";

function scriptedFetch(steps: Partial<Record<CixyLlmProvider, Step[]>>): { urls: string[]; inits: RequestInit[] } {
  const urls: string[] = [];
  const inits: RequestInit[] = [];
  const cursor = new Map<string, number>();
  global.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    urls.push(url);
    inits.push(init ?? {});
    const id = providerOf(url);
    if (id === "unknown") throw new Error("unexpected url");
    const list = steps[id] ?? [];
    const index = cursor.get(id) ?? 0;
    cursor.set(id, index + 1);
    const step = list[index] ?? list[list.length - 1];
    if (!step) throw new Error(`unscripted ${id}`);
    if (step === "timeout") {
      const error = new Error("timed out");
      error.name = "TimeoutError";
      throw error;
    }
    if ("text" in step) return okFor(id, step.text);
    return jsonResponse(step.status, step.body ?? { error: "no" });
  }) as typeof fetch;
  return { urls, inits };
}

const ask = {
  system: "You are Cixy.",
  messages: [{ role: "user" as const, content: USER_TEXT }],
  maxTokens: 256,
};

const logs: string[] = [];

beforeEach(() => {
  clearLlmEnv();
  logs.length = 0;
  jest.spyOn(console, "info").mockImplementation((...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  });
});

afterEach(() => {
  global.fetch = originalFetch;
  Date.now = originalNow;
  jest.restoreAllMocks();
  clearLlmEnv();
});

const SCRIPT = {
  title: "Hook fast",
  hook: { start: 0, end: 2, onScreen: "Stop", voiceover: "Stop scrolling.", visual: "Tight open" },
  beats: [{ start: 2, end: 52, onScreen: "One idea", voiceover: "Here is the point.", visual: "Hold the face" }],
  cta: { start: 52, end: 60, onScreen: "Loop it", voiceover: "End on the open.", visual: "Return" },
  hashtags: ["#shorts"],
};

describe("cixy text provider chain", () => {
  it("tries Cloudflare first, then Gemini, and stops at the first success", async () => {
    expect(CIXY_LLM_ORDER).toEqual(["cloudflare", "gemini", "openrouter", "groq", "anthropic"]);
    expect(CIXY_LLM_TIMEOUT_MS.cloudflare).toBe(15_000);
    expect(CIXY_LLM_TIMEOUT_MS.gemini).toBe(15_000);
    expect(CIXY_LLM_DEFAULT_MODELS.gemini).toBe("gemini-2.5-flash-lite");
    expect(CIXY_LLM_DEFAULT_MODELS.openrouter).toBe("google/gemma-4-31b-it:free");
    expect(CIXY_LLM_BENCH_MS).toBe(60_000);
    const budget = CIXY_LLM_ORDER.reduce((sum, id) => sum + CIXY_LLM_TIMEOUT_MS[id], 0);
    expect(budget).toBeLessThanOrEqual(CIXY_LLM_ROUTE_MAX_SECONDS * 1000);

    enable(CIXY_LLM_ORDER);
    const seen = scriptedFetch({
      cloudflare: [{ text: "from cloudflare" }],
      gemini: [{ text: "from gemini" }],
      openrouter: [{ text: "from openrouter" }],
      groq: [{ text: "from groq" }],
      anthropic: [{ text: "from anthropic" }],
    });

    const result = await cixyComplete(ask);
    expect(result).toEqual({
      text: "from cloudflare",
      provider: "cloudflare",
      model: CIXY_LLM_DEFAULT_MODELS.cloudflare,
    });
    expect(seen.urls.map(providerOf)).toEqual(["cloudflare"]);
    expect(seen.urls[0]?.includes(SECRET_KEY)).toBe(false);
    const headers = new Headers(seen.inits[0]?.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${SECRET_KEY}`);
    expect(seen.inits[0]?.signal).toBeInstanceOf(AbortSignal);
  });

  it("skips providers whose env vars are missing, including Groq", async () => {
    process.env.GEMINI_API_KEY = "   ";
    process.env.GROQ_API_KEY = "";
    enable(["openrouter", "anthropic"]);
    const seen = scriptedFetch({
      openrouter: [{ status: 500 }],
      anthropic: [{ text: "from anthropic" }],
    });

    const result = await cixyComplete(ask);
    expect(result.provider).toBe("anthropic");
    expect(result.text).toBe("from anthropic");
    expect(seen.urls.map(providerOf)).toEqual(["openrouter", "anthropic"]);
  });

  it("falls through a low credit balance and a 429, and benches both for 60 seconds", async () => {
    enable(["cloudflare", "gemini", "openrouter"]);
    let now = 1_000_000;
    Date.now = () => now;
    const seen = scriptedFetch({
      cloudflare: [{ status: 429, body: { error: "rate limit" } }, { text: "from cloudflare" }],
      gemini: [{ status: 400, body: { error: { message: "Your credit balance is too low to access the Anthropic API." } } }],
      openrouter: [{ text: "from openrouter" }],
    });

    const first = await cixyComplete(ask);
    expect(first.provider).toBe("openrouter");
    expect(first.model).toBe(CIXY_LLM_DEFAULT_MODELS.openrouter);
    expect(seen.urls.map(providerOf)).toEqual(["cloudflare", "gemini", "openrouter"]);

    seen.urls.length = 0;
    now = 1_000_000 + 30_000;
    const second = await cixyComplete(ask);
    expect(second.provider).toBe("openrouter");
    expect(seen.urls.map(providerOf)).toEqual(["openrouter"]);

    seen.urls.length = 0;
    now = 1_000_000 + CIXY_LLM_BENCH_MS + 1;
    const third = await cixyComplete(ask);
    expect(third.provider).toBe("cloudflare");
    expect(seen.urls.map(providerOf)[0]).toBe("cloudflare");
  });

  it("does not bench a timeout, and still tries when every provider is benched", async () => {
    enable(["cloudflare", "gemini"]);
    let now = 5_000;
    Date.now = () => now;
    const seen = scriptedFetch({
      cloudflare: ["timeout", { text: "from cloudflare" }],
      gemini: [{ text: "from gemini" }],
    });

    const first = await cixyComplete(ask);
    expect(first.provider).toBe("gemini");
    expect(seen.urls.map(providerOf)).toEqual(["cloudflare", "gemini"]);

    seen.urls.length = 0;
    now = 5_000 + 1_000;
    const during = await cixyComplete(ask);
    expect(during.provider).toBe("cloudflare");
    expect(seen.urls.map(providerOf)).toEqual(["cloudflare"]);

    clearLlmEnv();
    jest.spyOn(console, "info").mockImplementation((...args: unknown[]) => {
      logs.push(args.map(String).join(" "));
    });
    enable(["cloudflare", "gemini", "anthropic"]);
    now = 9_000;
    Date.now = () => now;
    const blocked = scriptedFetch({
      cloudflare: [{ status: 429, body: { error: "rate limit" } }, { text: "from cloudflare" }],
      gemini: [{ status: 429, body: { error: "too many requests" } }],
      anthropic: [{ status: 400, body: { error: { message: "Your credit balance is too low" } } }],
    });
    await expect(cixyComplete(ask)).rejects.toBeInstanceOf(CixyLlmError);
    blocked.urls.length = 0;
    now = 9_000 + 1_000;
    const forced = await cixyComplete(ask);
    expect(forced.provider).toBe("cloudflare");
    expect(blocked.urls.map(providerOf)[0]).toBe("cloudflare");
  });

  it("sends wallet, bank, card, and trading details only to Anthropic", async () => {
    expect(cixyTranscriptIsSensitive([{ content: "My wallet balance is 400 Ixis." }])).toBe(true);
    expect(cixyTranscriptIsSensitive([{ content: "card number 4242424242424242" }])).toBe(true);
    expect(cixyTranscriptIsSensitive([{ content: "My trading account is 88392011." }])).toBe(true);
    expect(cixyTranscriptIsSensitive([{ content: "A 60s clip costs 800 Ixis." }])).toBe(false);

    enable(["gemini", "cloudflare", "openrouter", "anthropic"]);
    const seen = scriptedFetch({
      gemini: [{ text: "should not be used" }],
      cloudflare: [{ text: "should not be used" }],
      anthropic: [{ text: "from anthropic" }],
    });
    const messages = [{ role: "user" as const, content: "My wallet balance is 400 Ixis." }];
    const result = await cixyComplete({
      ...ask,
      messages,
      sensitive: true,
      anthropicModel: "claude-sonnet-5",
    });
    expect(result.provider).toBe("anthropic");
    expect(result.model).toBe("claude-sonnet-5");
    expect(seen.urls.map(providerOf)).toEqual(["anthropic"]);
    const body = JSON.parse(String(seen.inits[0]?.body)) as { model: string; system: string };
    expect(body.model).toBe("claude-sonnet-5");
    expect(body.system).toBe("You are Cixy.");
  });

  it("does not fall through to a free provider when a sensitive Anthropic call is out of credit", async () => {
    enable(["gemini", "anthropic"]);
    const seen = scriptedFetch({
      gemini: [{ text: "from gemini" }],
      anthropic: [{ status: 400, body: { error: { message: "Your credit balance is too low" } } }],
    });
    await expect(cixyComplete({ ...ask, sensitive: true })).rejects.toMatchObject({
      billing: true,
      message: expect.stringMatching(/credit balance/),
    });
    expect(seen.urls.map(providerOf)).toEqual(["anthropic"]);
  });

  it("logs the provider and omits keys and message text", async () => {
    enable(["cloudflare", "gemini"]);
    scriptedFetch({
      cloudflare: [{ status: 429, body: { error: USER_TEXT } }],
      gemini: [{ text: "from gemini" }],
    });
    await cixyComplete(ask);
    const joined = logs.join("\n");
    expect(joined).toMatch(/cixy_llm_answered/);
    expect(joined).toMatch(/"provider":"gemini"/);
    expect(joined).toMatch(/"provider":"cloudflare"/);
    expect(joined.includes(SECRET_KEY)).toBe(false);
    expect(joined.includes(USER_TEXT)).toBe(false);
  });
});

describe("prompt length, JSON, and routes", () => {
  it("keeps the full persona for free models while the prompt is short", () => {
    expect(CIXY_SYSTEM_PROMPT.length).toBeLessThan(CIXY_FREE_PROMPT_LIMIT);
    expect(systemForFreeModels(CIXY_SYSTEM_PROMPT, CIXY_FREE_SYSTEM_PROMPT)).toBe(CIXY_SYSTEM_PROMPT);
    const long = `${"word ".repeat(900)}FULL_PROMPT_MARKER`;
    expect(long.length).toBeGreaterThan(CIXY_FREE_PROMPT_LIMIT);
    expect(systemForFreeModels(long, CIXY_FREE_SYSTEM_PROMPT)).toBe(CIXY_FREE_SYSTEM_PROMPT);
    expect(CIXY_FREE_SYSTEM_PROMPT.length).toBeLessThan(CIXY_FREE_PROMPT_LIMIT);
  });

  it("sends the full persona to Cloudflare and the caller's model to Anthropic", async () => {
    enable(["cloudflare", "anthropic"]);
    const seen = scriptedFetch({
      cloudflare: [{ status: 500 }],
      anthropic: [{ text: "from anthropic" }],
    });
    const result = await cixyComplete({
      system: CIXY_SYSTEM_PROMPT,
      systemFree: systemForFreeModels(CIXY_SYSTEM_PROMPT, CIXY_FREE_SYSTEM_PROMPT),
      messages: [{ role: "user", content: "How do I hook a Short?" }],
      anthropicModel: process.env.ANTHROPIC_MODEL?.trim() || "claude-sonnet-5",
    });
    expect(result.provider).toBe("anthropic");
    expect(result.model).toBe("claude-sonnet-5");
    const cloudflareBody = JSON.parse(String(seen.inits[0]?.body)) as { messages: Array<{ content: string }> };
    expect(cloudflareBody.messages[0]?.content).toBe(CIXY_SYSTEM_PROMPT);
    const anthropicBody = JSON.parse(String(seen.inits[1]?.body)) as { model: string; system: string };
    expect(anthropicBody.model).toBe("claude-sonnet-5");
    expect(anthropicBody.system).toBe(CIXY_SYSTEM_PROMPT);
  });

  it("strips code fences before validating JSON", () => {
    const fenced = "```json\n{\"caption\":\"A clear offer\"}\n```";
    expect(stripCodeFences(fenced)).toBe('{"caption":"A clear offer"}');
    expect(extractJsonObject(fenced)).toEqual({ caption: "A clear offer" });
    expect(extractJsonObject("no json here")).toBeNull();
    expect(extractJsonObject("```\n[1,2]\n```")).toBeNull();
  });

  it("gives the chat route 60s and the jobs route enough time for the chain", () => {
    const chat = readFileSync("app/api/cixy/route.ts", "utf8");
    const jobs = readFileSync("app/api/jobs/route.ts", "utf8");
    const vercel = readFileSync("vercel.json", "utf8");
    expect(chat).toMatch(/export const maxDuration = 60/);
    expect(chat).toMatch(/claude-sonnet-5/);
    expect(chat).toMatch(/cixyTranscriptIsSensitive/);
    expect(jobs).toMatch(/export const maxDuration = 300/);
    expect(vercel).toMatch(/"app\/api\/cixy\/route\.ts"/);
    expect(vercel).toContain('"maxDuration": 60');
    expect(300).toBeGreaterThanOrEqual(CIXY_LLM_ROUTE_MAX_SECONDS);
  });
});

describe("script writer on the chain", () => {
  it("accepts fenced JSON from the next provider after a billing error", async () => {
    enable(["cloudflare", "gemini"]);
    const seen = scriptedFetch({
      cloudflare: [{ status: 400, body: { error: "Your credit balance is too low" } }],
      gemini: [{ text: "```json\n" + JSON.stringify(SCRIPT) + "\n```" }],
    });
    const out = await generateScriptWithSource("hooks that work", "fitness", "vertical");
    expect(out.source).toBe("anthropic");
    expect(out.script.title).toBe("Hook fast");
    expect(out.script.captionsVtt.startsWith("WEBVTT")).toBe(true);
    expect(seen.urls.map(providerOf)).toEqual(["cloudflare", "gemini"]);
    expect(logs.join("\n").includes("hooks that work")).toBe(false);
  });

  it("keeps a trading-account idea off the free providers", async () => {
    enable(["gemini", "anthropic"]);
    const seen = scriptedFetch({
      gemini: [{ text: "```json\n" + JSON.stringify(SCRIPT) + "\n```" }],
      anthropic: [{ status: 400, body: { error: { message: "Your credit balance is too low" } } }],
    });
    const out = await generateScriptWithSource("My trading account is 88392011", null, "vertical");
    expect(out.source).toBe("template");
    expect(out.fallbackReason).toBe("anthropic 400");
    expect(seen.urls.map(providerOf)).toEqual(["anthropic"]);
  });
});
