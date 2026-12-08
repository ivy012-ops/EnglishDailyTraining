import { GoogleGenAI } from "@google/genai";

// Tried in order. If a model is overloaded (503), rate-limited (429) or
// unavailable (404), the next one is used. Override with GEMINI_MODELS
// (comma-separated) in the environment if Google renames models.
const DEFAULT_MODELS = ["gemini-flash-latest", "gemini-2.5-flash", "gemini-flash-lite-latest"];
const RETRYABLE = new Set([404, 429, 500, 503]);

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
  if (status === 503) return "The AI service is busy right now. Please tap Retry in a moment.";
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

  let lastStatus = 500;
  for (const model of modelChain(params.model)) {
    try {
      const response = await ai.models.generateContent({ model, contents, config: params.config });
      if (model !== params.model) console.log(`AI fallback succeeded with ${model}`);
      return response.text || "";
    } catch (error: any) {
      lastStatus = statusOf(error);
      console.warn(`AI model ${model} failed (${lastStatus}):`, error?.message);
      if (!RETRYABLE.has(lastStatus)) {
        throw new AIError(friendlyMessage(lastStatus), lastStatus);
      }
    }
  }
  throw new AIError(friendlyMessage(lastStatus), lastStatus === 404 ? 503 : lastStatus);
}
