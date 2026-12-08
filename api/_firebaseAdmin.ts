import { initializeApp, getApps, cert, applicationDefault, App } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore, Firestore } from "firebase-admin/firestore";

// Same project and named database as firebase-applet-config.json (not secrets).
const PROJECT_ID = process.env.FIREBASE_PROJECT_ID || "gen-lang-client-0515745813";
const DATABASE_ID = process.env.FIRESTORE_DATABASE_ID || "ai-studio-ef6eef9b-d646-4939-9545-a90c216b9de4";

function credential() {
  // FIREBASE_SERVICE_ACCOUNT = the service-account JSON (raw or base64-encoded).
  // Locally you can instead set GOOGLE_APPLICATION_CREDENTIALS to the JSON file path.
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT?.trim();
  if (!raw) return applicationDefault();
  const json = raw.startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8");
  return cert(JSON.parse(json));
}

let app: App | undefined;
let db: Firestore | undefined;

export function adminApp(): App {
  if (!app) app = getApps()[0] ?? initializeApp({ credential: credential(), projectId: PROJECT_ID });
  return app;
}

export function adminDb(): Firestore {
  if (!db) db = getFirestore(adminApp(), DATABASE_ID);
  return db;
}

export function adminAuth() {
  return getAuth(adminApp());
}
