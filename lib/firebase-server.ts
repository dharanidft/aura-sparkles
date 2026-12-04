/**
 * Server-side Firebase ID Token verifier via Google Identity Toolkit API.
 * Prevents unverified client-supplied { uid, email, phone } spoofing.
 */

export interface VerifiedFirebaseUser {
  uid: string;
  email?: string;
  emailVerified: boolean;
  phoneNumber?: string;
  displayName?: string;
}

export async function verifyFirebaseIdToken(idToken: string): Promise<{
  valid: boolean;
  user?: VerifiedFirebaseUser;
  error?: string;
}> {
  const apiKey = process.env.NEXT_PUBLIC_FIREBASE_API_KEY || "";
  if (!apiKey) {
    return { valid: false, error: "Firebase API key is not configured on the server." };
  }
  if (!idToken || typeof idToken !== "string") {
    return { valid: false, error: "Missing Firebase ID token." };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 6000);

  try {
    const res = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(apiKey)}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ idToken }),
        signal: controller.signal,
        cache: "no-store",
      }
    );
    clearTimeout(timer);

    const data = await res.json().catch(() => null);
    if (!res.ok || !data?.users?.length) {
      const msg = data?.error?.message || "Invalid or expired Firebase ID token.";
      return { valid: false, error: msg };
    }

    const fbUser = data.users[0];
    return {
      valid: true,
      user: {
        uid: fbUser.localId,
        email: fbUser.email ? String(fbUser.email).trim().toLowerCase() : undefined,
        emailVerified: Boolean(fbUser.emailVerified),
        phoneNumber: fbUser.phoneNumber || undefined,
        displayName: fbUser.displayName || undefined,
      },
    };
  } catch (err: any) {
    clearTimeout(timer);
    return { valid: false, error: err?.message || "Failed to verify Firebase ID token." };
  }
}
