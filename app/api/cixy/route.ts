// Cixy text walks the free-provider chain, then Anthropic. See lib/ai/cixy-llm.ts.
import { NextResponse } from "next/server";
import { cixyUnavailableReply } from "@/lib/apixis-cixy";
import type { NextRequest } from "next/server";
import {
  cixyComplete,
  cixyLlmConfigured,
  cixyTranscriptIsSensitive,
  CixyLlmError,
  systemForFreeModels,
} from "@/lib/ai/cixy-llm";
// Shared Apixis Cixy character + PersonalContentBot expert role (single source for this repo).
import { CIXY_FREE_SYSTEM_PROMPT, CIXY_SYSTEM_PROMPT } from "@/lib/cixy-persona";

// The chain's timeouts add up to 54s. 60s covers that plus a little overhead.
export const maxDuration = 60;

// Public widget: cap input and rate per IP (per instance — a speed bump against
// scripted abuse, not a global quota).
const MAX_CHARS = 2000;
const hits = new Map<string, number[]>();
function rateLimited(ip: string, max = 20, windowMs = 10 * 60 * 1000, now = Date.now()) {
  const recent = (hits.get(ip) ?? []).filter((t) => now - t < windowMs);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 5000) hits.clear();
  return recent.length > max;
}

export async function POST(req: NextRequest) {
  if (!cixyLlmConfigured()) {
    const fallback = cixyUnavailableReply(null);
    return NextResponse.json(
      { error: fallback.reply, reply: fallback.reply, code: "cixy_unavailable" },
      { status: fallback.status },
    );
  }

  const ip = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
  if (rateLimited(ip)) {
    return NextResponse.json({ error: "Too many messages. Please wait a few minutes." }, { status: 429 });
  }

  try {
    const body = (await req.json()) as { messages?: unknown };
    // Only well-formed turns, last 10, each capped; the conversation must end with the user.
    const messages = (Array.isArray(body.messages) ? body.messages : [])
      .filter(
        (m): m is { role: "user" | "assistant"; content: string } =>
          !!m &&
          typeof m === "object" &&
          ((m as { role?: unknown }).role === "user" || (m as { role?: unknown }).role === "assistant") &&
          typeof (m as { content?: unknown }).content === "string",
      )
      .slice(-10)
      .map((m) => ({ role: m.role, content: m.content.slice(0, MAX_CHARS) }));

    if (messages.length === 0 || messages[messages.length - 1].role !== "user") {
      return NextResponse.json({ error: "No messages provided" }, { status: 400 });
    }

    // Wallet, bank, card, and trading details stay on Anthropic. The full persona
    // is short enough that free models receive it too; a very long prompt would use the trim.
    const result = await cixyComplete({
      system: CIXY_SYSTEM_PROMPT,
      systemFree: systemForFreeModels(CIXY_SYSTEM_PROMPT, CIXY_FREE_SYSTEM_PROMPT),
      messages,
      maxTokens: 1024,
      sensitive: cixyTranscriptIsSensitive(messages),
      anthropicModel: process.env.ANTHROPIC_MODEL?.trim() || "claude-sonnet-5",
    });
    return NextResponse.json({ reply: result.text });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Chat failed";
    console.error("Cixy chat error:", message);
    const status = err instanceof CixyLlmError ? err.status : null;
    const fallback = cixyUnavailableReply(status);
    return NextResponse.json(
      { error: fallback.reply, reply: fallback.reply, code: "cixy_unavailable" },
      { status: fallback.status },
    );
  }
}
