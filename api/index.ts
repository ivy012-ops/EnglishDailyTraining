import express, { NextFunction, Request, Response } from "express";
import dotenv from "dotenv";
import { generateWithFallback } from "./_gemini.js";
import { admin } from "./_firebaseAdmin.js";
import { completeSession, getStatus, startSession, useSessionCall } from "./_sessions.js";
import { ApiError, clampConfig, isFeature, MAX_PROMPT_CHARS } from "./_rules.js";

dotenv.config();

const app = express();
app.use(express.json({ limit: "100kb" }));

const ADMIN_EMAILS = (process.env.ADMIN_EMAILS || "thisisbaebae@gmail.com")
  .split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);

type AuthedRequest = Request & { uid?: string; email?: string };

function geminiKey(): string {
  const key = (process.env.GEMINI_API_KEY || "").trim().replace(/^["']|["']$/g, "");
  if (!key || key === "MY_GEMINI_API_KEY" || key.includes("TODO") || !key.startsWith("AIza")) {
    throw new ApiError(500, "server_misconfigured", "The AI service is not configured. Please try again later.");
  }
  return key;
}

function sendError(res: Response, error: any) {
  if (error instanceof ApiError) {
    if (error.status >= 500) console.error(`API ${error.code}: ${error.message}`);
    return res.status(error.status).json({ error: error.message, code: error.code });
  }
  const status = typeof error?.status === "number" ? error.status : 500;
  console.error("API error:", error);
  // Gemini failures (busy / rate limited) come through here with their status.
  return res.status(status).json({
    error: status === 500 ? "Something went wrong. Please try again." : error.message,
    code: status === 429 || status === 503 ? "ai_busy" : "server_error",
  });
}

// Every AI route requires a signed-in Firebase user.
async function requireUser(req: AuthedRequest, res: Response, next: NextFunction) {
  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!token) return sendError(res, new ApiError(401, "sign_in_required", "Please sign in to use AI practice."));
  let auth;
  try {
    ({ auth } = await admin());
  } catch (error) {
    return sendError(res, error);
  }
  try {
    const decoded = await auth.verifyIdToken(token);
    req.uid = decoded.uid;
    req.email = decoded.email?.toLowerCase();
  } catch {
    return sendError(res, new ApiError(401, "invalid_token", "Your sign-in has expired. Please sign in again."));
  }
  next();
}

// Open a practice session: checks Pro (for Real-life Scenarios) and the daily limit.
// Opening is free; /api/session/complete counts it. Returns the id every AI call must carry.
app.post("/api/session/start", requireUser, async (req: AuthedRequest, res) => {
  try {
    const { feature } = req.body || {};
    if (!isFeature(feature)) throw new ApiError(400, "bad_request", "Unknown practice type.");
    const isAdmin = !!req.email && ADMIN_EMAILS.includes(req.email);
    const result = await startSession(req.uid!, feature, { isAdmin });
    res.json(result);
  } catch (error) {
    sendError(res, error);
  }
});

// Finish a practice session. This is when it uses one of today's sessions.
app.post("/api/session/complete", requireUser, async (req: AuthedRequest, res) => {
  try {
    const { sessionId } = req.body || {};
    if (typeof sessionId !== "string" || !/^[A-Za-z0-9]{10,40}$/.test(sessionId)) {
      throw new ApiError(400, "session_required", "Unknown practice session.");
    }
    res.json(await completeSession(req.uid!, sessionId));
  } catch (error) {
    sendError(res, error);
  }
});

// The signed-in user's plan and today's usage, read by the server so it works
// whatever the deployed Firestore rules are.
app.get("/api/me", requireUser, async (req: AuthedRequest, res) => {
  try {
    res.json(await getStatus(req.uid!));
  } catch (error) {
    sendError(res, error);
  }
});

// Gemini proxy. Only works inside a session started above; the model is chosen here, not by the client.
app.post("/api/ai/generate", requireUser, async (req: AuthedRequest, res) => {
  try {
    const { sessionId, contents, config } = req.body || {};
    if (typeof sessionId !== "string" || !/^[A-Za-z0-9]{10,40}$/.test(sessionId)) {
      throw new ApiError(400, "session_required", "Please start a practice session first.");
    }
    if (contents === undefined || JSON.stringify(contents).length > MAX_PROMPT_CHARS) {
      throw new ApiError(400, "bad_request", "The request was empty or too long.");
    }
    const apiKey = geminiKey();
    await useSessionCall(req.uid!, sessionId);
    const text = await generateWithFallback(apiKey, { contents, config: clampConfig(config) });
    res.json({ text });
  } catch (error) {
    sendError(res, error);
  }
});

// Admin-only connectivity check.
app.get("/api/diagnostics", requireUser, async (req: AuthedRequest, res) => {
  if (!req.email || !ADMIN_EMAILS.includes(req.email)) {
    return sendError(res, new ApiError(403, "admin_only", "Diagnostics are for admins only."));
  }
  try {
    const text = await generateWithFallback(geminiKey(), {
      contents: "Say 'OK'",
      config: { maxOutputTokens: 256 },
    });
    if (text.includes("OK")) res.json({ status: "success", message: "API Connection Successful" });
    else res.json({ status: "error", message: "Unexpected Response", details: text.slice(0, 200) });
  } catch (error: any) {
    res.json({ status: "error", message: error?.message || "Connection Failed" });
  }
});

export default app;
