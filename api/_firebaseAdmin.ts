import { ApiError } from "./_rules.js";

// Same project and named database as firebase-applet-config.json (not secrets).
const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || "gen-lang-client-0515745813";
const DATABASE_ID = process.env.FIRESTORE_DATABASE_ID || "ai-studio-ef6eef9b-d646-4939-9545-a90c216b9de4";

export interface Admin {
  auth: import("firebase-admin/auth").Auth;
  db: import("firebase-admin/firestore").Firestore;
  FieldValue: typeof import("firebase-admin/firestore").FieldValue;
}

function misconfigured(message: string): ApiError {
  return new ApiError(500, "server_misconfigured", message);
}

function readServiceAccount(): Record<string, unknown> | undefined {
  // FIREBASE_SERVICE_ACCOUNT = the service-account JSON (raw or base64-encoded).
  // Locally you can instead set GOOGLE_APPLICATION_CREDENTIALS to the JSON file path.
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT?.trim();
  if (!raw) {
    if (process.env.VERCEL) {
      throw misconfigured(
        `FIREBASE_SERVICE_ACCOUNT is not set for this ${process.env.VERCEL_ENV || ""} deployment. Add it in Vercel → Settings → Environment Variables, then redeploy.`,
      );
    }
    return undefined;
  }
  try {
    const text = raw.startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8");
    const json = JSON.parse(text);
    if (typeof json.private_key !== "string" || typeof json.client_email !== "string") throw new Error();
    return json;
  } catch {
    // Never echo the value: it contains the private key.
    throw misconfigured("FIREBASE_SERVICE_ACCOUNT is not a valid service-account key. Paste the whole downloaded JSON file, including the { } braces.");
  }
}

async function init(): Promise<Admin> {
  const serviceAccount = readServiceAccount();
  let appMod: typeof import("firebase-admin/app");
  let authMod: typeof import("firebase-admin/auth");
  let fsMod: typeof import("firebase-admin/firestore");
  try {
    [appMod, authMod, fsMod] = await Promise.all([
      import("firebase-admin/app"),
      import("firebase-admin/auth"),
      import("firebase-admin/firestore"),
    ]);
  } catch (error: any) {
    console.error("firebase-admin failed to load", error);
    throw misconfigured(`Firebase Admin failed to load: ${String(error?.message || error).slice(0, 200)}`);
  }
  let app: import("firebase-admin/app").App;
  try {
    app = appMod.getApps()[0] ?? appMod.initializeApp({
      credential: serviceAccount ? appMod.cert(serviceAccount as any) : appMod.applicationDefault(),
      projectId: PROJECT_ID,
    });
  } catch (error: any) {
    console.error("firebase-admin init failed", error?.message);
    throw misconfigured("FIREBASE_SERVICE_ACCOUNT was read but its private key is invalid. Download a new key and paste the whole file.");
  }
  return {
    auth: authMod.getAuth(app),
    db: fsMod.getFirestore(app, DATABASE_ID),
    FieldValue: fsMod.FieldValue,
  };
}

let pending: Promise<Admin> | null = null;

/** Lazily load and initialise Firebase Admin. Setup problems become clear ApiErrors. */
export function admin(): Promise<Admin> {
  if (!pending) {
    pending = init().catch((error) => {
      pending = null; // retry on the next request
      throw error;
    });
  }
  return pending;
}
