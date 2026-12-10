import { GoogleGenAI } from "@google/genai";

// Tried in order. If a model is overloaded (503), rate-limited (429) or
// unavailable (404), the next one is used. Override with GEMINI_MODELS
// (comma-separated) in the environment if Google renames models.
const DEFAULT_MODELS = ["gemini-flash-latest", "gemini-2.5-flash", "gemini-flash-lite-latest"];
const RETRYABLE = new Set([404, 429, 500, 503, 504]);
const PER_MODEL_TIMEOUT_MS = 25_000;
const TOTAL_BUDGET_MS = 52_000; // stays under Vercel's 60s maxDuration
const MIN_ATTEMPT_MS = 8_000;

export class AIError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

function modelChain(requested?: string): string[] {
  const configured = (process.env.GEMINI_MODELS || "")
    .split(",").map(m => m.trim()).filter(Boolean);
  const base = configured.length ? configured : DEFAULT_MODELS;
  return Array.from(new Set([requested, ...base].filter(Boolean) as string[]));
}

function statusOf(error: any): number {
  if (typeof error?.status === "number") return error.status;
  const match = String(error?.message || "").match(/"code"\s*:\s*(\d{3})/);
  return match ? Number(match[1]) : 500;
}

function friendlyMessage(status: number): string {
  if (status === 429) return "The AI has reached its usage limit for now. Please try again in a minute.";
  if (status === 503 || status === 504) return "The AI service is busy right now. Please tap Retry in a moment.";
  return "The AI couldn't respond. Please try again.";
}

export async function generateWithFallback(
  apiKey: string,
  params: { model?: string; contents: any; config?: any }
): Promise<string> {
  const ai = new GoogleGenAI({ apiKey });
  const contents = typeof params.contents === "string"
    ? [{ role: "user", parts: [{ text: params.contents }] }]
    : params.contents;

  // Vercel stops the function at 60s. Give each model a time slice so a hanging model
  // falls through to the next one instead of timing out the whole request.
  const deadline = Date.now() + TOTAL_BUDGET_MS;
  let lastStatus = 500;
  for (const model of modelChain(params.model)) {
    const remaining = deadline - Date.now();
    if (remaining < MIN_ATTEMPT_MS) break;
    const timeoutMs = Math.min(PER_MODEL_TIMEOUT_MS, remaining);
    try {
      const response = await ai.models.generateContent({
        model,
        contents,
        config: { ...(params.config || {}), abortSignal: AbortSignal.timeout(timeoutMs) },
      });
      if (model !== params.model) console.log(`AI fallback succeeded with ${model}`);
      return response.text || "";
    } catch (error: any) {
      const timedOut = error?.name === "TimeoutError" || error?.name === "AbortError";
      lastStatus = timedOut ? 504 : statusOf(error);
      console.warn(`AI model ${model} failed (${timedOut ? `timed out after ${timeoutMs}ms` : lastStatus}):`, error?.message);
      if (!RETRYABLE.has(lastStatus)) {
        throw new AIError(friendlyMessage(lastStatus), lastStatus);
      }
    }
  }
  throw new AIError(friendlyMessage(lastStatus), lastStatus === 404 || lastStatus === 504 ? 503 : lastStatus);
}
