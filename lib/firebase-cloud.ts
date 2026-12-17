import crypto from "crypto";

const PROJECT_ID = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || "aura-sparkles";
const STORAGE_BUCKET =
  process.env.NEXT_PUBLIC_FIREBASE_STORAGE_BUCKET || `${PROJECT_ID}.firebasestorage.app`;

let cachedToken: { token: string; expiresAt: number } | null = null;

export function isFirebaseAdminConfigured(): boolean {
  return Boolean(
    process.env.FIREBASE_CLIENT_EMAIL?.trim() &&
      process.env.FIREBASE_PRIVATE_KEY?.trim()
  );
}

export async function getFirebaseAccessToken(): Promise<string | null> {
  if (!isFirebaseAdminConfigured()) return null;

  const now = Math.floor(Date.now() / 1000);
  if (cachedToken && cachedToken.expiresAt > now + 60) {
    return cachedToken.token;
  }

  try {
    const clientEmail = process.env.FIREBASE_CLIENT_EMAIL!.trim();
    const privateKey = process.env.FIREBASE_PRIVATE_KEY!.replace(/\\n/g, "\n");

    const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
    const claim = Buffer.from(
      JSON.stringify({
        iss: clientEmail,
        scope:
          "https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/devstorage.full_control",
        aud: "https://oauth2.googleapis.com/token",
        iat: now,
        exp: now + 3600,
      })
    ).toString("base64url");

    const signature = crypto
      .createSign("RSA-SHA256")
      .update(`${header}.${claim}`)
      .sign(privateKey, "base64url");

    const res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${header}.${claim}.${signature}`,
    });

    if (!res.ok) return null;
    const data = await res.json();
    if (!data.access_token) return null;

    cachedToken = {
      token: data.access_token,
      expiresAt: now + (Number(data.expires_in) || 3600),
    };
    return cachedToken.token;
  } catch (err) {
    console.warn("[Firebase Cloud] Failed to mint access token:", err);
    return null;
  }
}

/**
 * Reads a JSON collection document from Firestore (`aura_store/{docId}`).
 */
export async function readFirestoreCollection<T>(docId: string): Promise<T | null> {
  const token = await getFirebaseAccessToken();
  if (!token) return null;

  try {
    const url = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/aura_store/${encodeURIComponent(docId)}`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      cache: "no-store",
    });
    if (!res.ok) return null;
    const doc = await res.json();
    const raw = doc?.fields?.payload?.stringValue;
    if (!raw) return null;
    return JSON.parse(raw) as T;
  } catch (err) {
    console.warn(`[Firebase Cloud] Firestore read failed for ${docId}:`, err);
    return null;
  }
}

/**
 * Writes a JSON collection document to Firestore (`aura_store/{docId}`).
 */
export async function writeFirestoreCollection(docId: string, data: unknown): Promise<boolean> {
  const token = await getFirebaseAccessToken();
  if (!token) return false;

  try {
    const url = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/aura_store/${encodeURIComponent(docId)}`;
    const res = await fetch(url, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        fields: {
          payload: { stringValue: JSON.stringify(data) },
          updatedAt: { stringValue: new Date().toISOString() },
        },
      }),
    });
    return res.ok;
  } catch (err) {
    console.warn(`[Firebase Cloud] Firestore write failed for ${docId}:`, err);
    return false;
  }
}

/**
 * Uploads a binary file (product image or UPI proof) to Firebase Storage
 * and returns a persistent Firebase download URL.
 */
export async function uploadToFirebaseStorage(
  objectPath: string,
  buffer: Buffer,
  contentType: string
): Promise<string | null> {
  const token = await getFirebaseAccessToken();
  if (!token) return null;

  try {
    const downloadToken = crypto.randomUUID();
    const uploadUrl = `https://firebasestorage.googleapis.com/v0/b/${STORAGE_BUCKET}/o?uploadType=media&name=${encodeURIComponent(objectPath)}`;
    const res = await fetch(uploadUrl, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": contentType,
        "X-Goog-Meta-FirebaseStorageDownloadTokens": downloadToken,
      },
      body: new Uint8Array(buffer),
    });
    if (!res.ok) return null;

    return `https://firebasestorage.googleapis.com/v0/b/${STORAGE_BUCKET}/o/${encodeURIComponent(objectPath)}?alt=media&token=${downloadToken}`;
  } catch (err) {
    console.warn(`[Firebase Cloud] Storage upload failed for ${objectPath}:`, err);
    return null;
  }
}

/**
 * Stores an uploaded image in Firestore (`aura_media/{filename}`) so it persists
 * across ephemeral container restarts on the free Firebase Spark plan.
 */
export async function saveMediaToFirestore(
  filename: string,
  buffer: Buffer,
  contentType: string
): Promise<boolean> {
  if (buffer.length > 700 * 1024) return false; // Stay safely under Firestore 1MB doc limit
  const token = await getFirebaseAccessToken();
  if (!token) return false;

  try {
    const url = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/aura_media/${encodeURIComponent(filename)}`;
    const res = await fetch(url, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        fields: {
          contentType: { stringValue: contentType },
          data: { stringValue: buffer.toString("base64") },
          updatedAt: { stringValue: new Date().toISOString() },
        },
      }),
    });
    return res.ok;
  } catch (err) {
    console.warn(`[Firebase Cloud] Firestore media save failed for ${filename}:`, err);
    return false;
  }
}

export async function readMediaFromFirestore(
  filename: string
): Promise<{ buffer: Buffer; contentType: string } | null> {
  const token = await getFirebaseAccessToken();
  if (!token) return null;

  try {
    const url = `https://firestore.googleapis.com/v1/projects/${PROJECT_ID}/databases/(default)/documents/aura_media/${encodeURIComponent(filename)}`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${token}` },
      cache: "force-cache",
    });
    if (!res.ok) return null;
    const doc = await res.json();
    const base64 = doc?.fields?.data?.stringValue;
    const contentType = doc?.fields?.contentType?.stringValue || "image/jpeg";
    if (!base64) return null;
    return { buffer: Buffer.from(base64, "base64"), contentType };
  } catch {
    return null;
  }
}
