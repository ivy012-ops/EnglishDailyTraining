import { auth } from '../firebase';

export type AIFeature = 'scenario' | 'impromptu' | 'vocab' | 'placement';

/** A refusal from the server that retrying won't fix (sign-in, Pro, limits). */
export class AIAccessError extends Error {
  constructor(public code: string, message: string, public status: number) {
    super(message);
  }
}

// App listens for these to show the paywall or the daily-limit modal.
const LIMIT_EVENT = 'speakflow:ai-limit';
export type LimitCode = 'pro_required' | 'daily_limit' | 'placement_limit' | 'sign_in_required';

export function onAILimit(handler: (code: LimitCode) => void): () => void {
  const listener = (e: Event) => handler((e as CustomEvent<LimitCode>).detail);
  window.addEventListener(LIMIT_EVENT, listener);
  return () => window.removeEventListener(LIMIT_EVENT, listener);
}

const ACCESS_CODES = new Set([
  'sign_in_required', 'invalid_token', 'pro_required', 'daily_limit', 'placement_limit', 'too_many_starts',
  'session_required', 'session_not_found', 'session_forbidden', 'session_expired',
  'session_call_limit', 'bad_request', 'admin_only', 'server_misconfigured',
]);
const MODAL_CODES = new Set(['pro_required', 'daily_limit', 'placement_limit', 'too_many_starts', 'sign_in_required', 'invalid_token']);

/** fetch() with the signed-in user's Firebase ID token attached. */
export async function authedFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const user = auth.currentUser;
  if (!user) {
    throw new AIAccessError('sign_in_required', 'Please sign in to use AI practice.', 401);
  }
  const token = await user.getIdToken();
  return fetch(path, {
    ...init,
    headers: { 'Content-Type': 'application/json', ...(init.headers || {}), Authorization: `Bearer ${token}` },
  });
}

async function toError(response: Response): Promise<Error> {
  const raw = await response.text();
  let message = `AI request failed (${response.status})`;
  let code = '';
  try {
    const body = JSON.parse(raw);
    message = body.error || message;
    code = body.code || '';
  } catch { /* non-JSON error page, e.g. a timeout */ }
  if (ACCESS_CODES.has(code)) {
    if (MODAL_CODES.has(code)) {
      window.dispatchEvent(new CustomEvent<LimitCode>(LIMIT_EVENT, {
        detail: (code === 'invalid_token' ? 'sign_in_required'
          : code === 'too_many_starts' ? 'daily_limit' : code) as LimitCode,
      }));
    }
    return new AIAccessError(code, message, response.status);
  }
  const err = new Error(message);
  (err as any).status = response.status;
  return err;
}

export interface StartedSession {
  sessionId: string;
  remaining: number;
  dailyLimit: number;
  isPro: boolean;
}

/** Ask the server to open a practice session (free until it is completed). */
export async function startAISession(feature: AIFeature): Promise<StartedSession> {
  const response = await authedFetch('/api/session/start', {
    method: 'POST',
    body: JSON.stringify({ feature }),
  });
  if (!response.ok) throw await toError(response);
  return response.json();
}

/** Tell the server a session was finished. This is when it uses one of today's sessions. */
export async function completeAISession(sessionId: string): Promise<{ counted: boolean; remaining: number }> {
  const response = await authedFetch('/api/session/complete', {
    method: 'POST',
    body: JSON.stringify({ sessionId }),
  });
  if (!response.ok) throw await toError(response);
  return response.json();
}

/** One AI call inside a session. Retries only on busy / network errors. */
export async function callAI(
  params: { sessionId: string; contents: any; config?: any; model?: string },
  retries = 2,
  delay = 2000,
): Promise<{ text: string }> {
  try {
    const { model: _ignored, ...body } = params; // the server picks the model
    const response = await authedFetch('/api/ai/generate', {
      method: 'POST',
      body: JSON.stringify(body),
    });
    if (!response.ok) throw await toError(response);
    return response.json();
  } catch (error) {
    if (error instanceof AIAccessError || retries <= 0) throw error;
    console.warn(`AI request failed. Retrying in ${delay}ms... (${retries} retries left)`);
    await new Promise(resolve => setTimeout(resolve, delay));
    return callAI(params, retries - 1, delay * 2);
  }
}

/**
 * A practice session that opens lazily on its first AI call. It only uses one of
 * today's sessions once completed (completeAISession). All calls from one screen share it.
 */
export class AISession {
  id: string | null = null;
  private starting: Promise<string> | null = null;

  constructor(public feature: AIFeature, private onStarted?: (s: StartedSession) => void) {}

  async ensure(): Promise<string> {
    if (this.id) return this.id;
    if (!this.starting) {
      this.starting = startAISession(this.feature)
        .then(s => {
          this.id = s.sessionId;
          this.onStarted?.(s);
          return s.sessionId;
        })
        .finally(() => { this.starting = null; });
    }
    return this.starting;
  }

  async generate(params: { contents: any; config?: any; model?: string }): Promise<{ text: string }> {
    const sessionId = await this.ensure();
    try {
      return await callAI({ ...params, sessionId });
    } catch (error) {
      // Expired or used-up session: start a fresh one once and retry.
      if (error instanceof AIAccessError && (error.code === 'session_expired' || error.code === 'session_not_found')) {
        this.id = null;
        const fresh = await this.ensure();
        return callAI({ ...params, sessionId: fresh });
      }
      throw error;
    }
  }
}
