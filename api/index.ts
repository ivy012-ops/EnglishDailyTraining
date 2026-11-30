import express, { type Request, type Response, type NextFunction } from "express";
import { GoogleGenAI } from "@google/genai";
import { createRemoteJWKSet, jwtVerify } from "jose";
import dotenv from "dotenv";

dotenv.config({ path: [".env.local", ".env"] });

// Public identifiers (also in firebase-applet-config.json), not secrets.
const PROJECT_ID = "gen-lang-client-0515745813";
const DATABASE_ID = "ai-studio-ef6eef9b-d646-4939-9545-a90c216b9de4";

const ALLOWED_MODELS = new Set(["gemini-flash-latest"]);
const MAX_PROMPT_CHARS = 30_000;
const MAX_OUTPUT_TOKENS = 4096;
const RATE_LIMIT = 20; // AI requests per user per window
const RATE_WINDOW_MS = 60_000;

const firebaseKeys = createRemoteJWKSet(
  new URL("https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com")
);

const app = express();
app.disable("x-powered-by");
app.use(express.json({ limit: "128kb" }));

// Reject any request without a valid Firebase ID token.
async function requireUser(req: Request, res: Response, next: NextFunction) {
  const token = req.headers.authorization?.match(/^Bearer (.+)$/)?.[1];
  if (!token) return res.status(401).json({ error: "Please sign in to use AI features." });

  try {
    const { payload } = await jwtVerify(token, firebaseKeys, {
      algorithms: ["RS256"],
      issuer: `https://securetoken.google.com/${PROJECT_ID}`,
      audience: PROJECT_ID,
    });
    if (!payload.sub) throw new Error("Token has no subject");
    res.locals.uid = payload.sub;
    res.locals.token = token;
    next();
  } catch {
    res.status(401).json({ error: "Your session is invalid or expired. Please sign in again." });
  }
}

// Admins are listed as documents in the `admins` collection (managed in the Firebase console).
async function requireAdmin(_req: Request, res: Response, next: NextFunction) {
  try {
    const url = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/${DATABASE_ID}/documents/admins/${encodeURIComponent(res.locals.uid)}`;
    const lookup = await fetch(url, { headers: { Authorization: `Bearer ${res.locals.token}` } });
    if (lookup.ok) return next();
  } catch (error) {
    console.error("Admin check failed:", error);
  }
  res.status(403).json({ error: "Admin access required." });
}

// Best-effort limiter: memory is per server instance and resets on cold start.
const hits = new Map<string, { count: number; resetAt: number }>();
function rateLimit(_req: Request, res: Response, next: NextFunction) {
  const now = Date.now();
  const entry = hits.get(res.locals.uid);
  if (!entry || now > entry.resetAt) {
    hits.set(res.locals.uid, { count: 1, resetAt: now + RATE_WINDOW_MS });
    return next();
  }
  if (++entry.count > RATE_LIMIT) {
    return res.status(429).json({ error: "Too many requests (429). Please wait a minute." });
  }
  next();
}

function getApiKey(): string | null {
  const key = process.env.GEMINI_API_KEY?.trim().replace(/^["']|["']$/g, "");
  return key && key.startsWith("AIza") ? key : null;
}

// Gemini API Proxy
app.post("/api/ai/generate", requireUser, rateLimit, async (req, res) => {
  const { model = "gemini-flash-latest", contents, config = {} } = req.body ?? {};

  if (!ALLOWED_MODELS.has(model)) {
    return res.status(400).json({ error: "Unsupported model." });
  }
  if (typeof contents !== "string" || !contents.trim() || contents.length > MAX_PROMPT_CHARS) {
    return res.status(400).json({ error: "Invalid prompt." });
  }

  const apiKey = getApiKey();
  if (!apiKey) {
    console.error("GEMINI_API_KEY is missing or malformed.");
    return res.status(500).json({ error: "AI service is not configured." });
  }

  // Forward only the options the app uses (no tools, system instructions, etc).
  const maxTokens = Number(config?.maxOutputTokens);
  const temperature = Number(config?.temperature);
  const safeConfig = {
    maxOutputTokens: maxTokens > 0 ? Math.min(maxTokens, MAX_OUTPUT_TOKENS) : MAX_OUTPUT_TOKENS,
    ...(config?.responseMimeType === "application/json" && { responseMimeType: "application/json" }),
    ...(temperature >= 0 && temperature <= 1 && { temperature }),
  };

  try {
    const ai = new GoogleGenAI({ apiKey });
    const response = await ai.models.generateContent({
      model,
      contents: [{ role: "user", parts: [{ text: contents }] }],
      config: safeConfig,
    });
    res.json({ text: response.text });
  } catch (error: any) {
    // Full details go to server logs only.
    console.error("AI Proxy Error:", error);
    const status = error?.status === 429 ? 429 : 502;
    res.status(status).json({
      error: status === 429 ? "AI quota exceeded (429)." : "AI request failed.",
    });
  }
});

// Diagnostics Endpoint (admin only)
app.get("/api/diagnostics", requireUser, requireAdmin, rateLimit, async (_req, res) => {
  const apiKey = getApiKey();
  if (!apiKey) {
    return res.json({ status: "error", message: "API Key Invalid", details: "GEMINI_API_KEY is missing or malformed." });
  }

  try {
    const ai = new GoogleGenAI({ apiKey });
    const response = await ai.models.generateContent({
      model: "gemini-flash-latest",
      contents: [{ role: "user", parts: [{ text: "Say 'OK'" }] }],
    });
    if (response.text?.includes("OK")) {
      res.json({ status: "success", message: "API Connection Successful" });
    } else {
      res.json({ status: "error", message: "Unexpected Response" });
    }
  } catch (error) {
    console.error("Diagnostics Error:", error);
    res.json({ status: "error", message: "Connection Failed", details: "See the server logs." });
  }
});

// Keep error responses free of stack traces and file paths.
app.use("/api", (error: any, _req: Request, res: Response, _next: NextFunction) => {
  console.error("API Error:", error);
  res.status(error?.status || 500).json({ error: "Request could not be processed." });
});

export default app;
