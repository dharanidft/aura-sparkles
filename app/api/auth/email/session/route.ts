import { NextResponse } from "next/server";
import { verifyFirebaseIdToken } from "@/lib/firebase-server";
import { 
  getCustomerByEmail, 
  saveCustomer, 
  generateCustomerUid,
  getCustomerAddresses,
  linkOrdersToCustomer
} from "@/lib/customer-store";
import { createSessionToken, SESSION_COOKIE_NAME, SESSION_MAX_AGE_SECONDS } from "@/lib/session";
import { isHttpsRequest } from "@/lib/security";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => ({}));
    const { idToken, displayName } = body;

    if (!idToken || typeof idToken !== "string") {
      return NextResponse.json(
        { error: "Verifiable Firebase ID token is required." },
        { status: 401 }
      );
    }

    // Verify Firebase JWT directly with Google Identity Toolkit
    const verification = await verifyFirebaseIdToken(idToken);
    if (!verification.valid || !verification.user?.email) {
      return NextResponse.json(
        { error: verification.error || "Invalid or unverified Firebase session token." },
        { status: 401 }
      );
    }

    const fbUser = verification.user;
    const cleanEmail = fbUser.email!;

    // Retrieve or create customer profile (preserve canonical customer UID if existing)
    let customer = getCustomerByEmail(cleanEmail);
    const now = new Date().toISOString();
    let isNewCustomer = false;

    if (!customer) {
      isNewCustomer = true;
      customer = {
        uid: fbUser.uid || generateCustomerUid(),
        email: cleanEmail,
        emailVerified: fbUser.emailVerified,
        displayName:
          (displayName || fbUser.displayName || "").trim() ||
          cleanEmail
            .split("@")[0]
            .replace(/[._-]/g, " ")
            .replace(/\b\w/g, (c: string) => c.toUpperCase()),
        createdAt: now,
        updatedAt: now,
        lastLoginAt: now,
        accountStatus: "ACTIVE",
      };
      saveCustomer(customer);
    } else {
      // Preserve canonical UID so saved addresses & linked orders remain attached
      customer.lastLoginAt = now;
      customer.emailVerified = fbUser.emailVerified || customer.emailVerified;
      if ((displayName || fbUser.displayName) && !customer.displayName) {
        customer.displayName = (displayName || fbUser.displayName || "").trim();
      }
      customer.updatedAt = now;
      saveCustomer(customer);
    }

    // Link previous guest orders placed with this email or phone
    linkOrdersToCustomer(customer.uid, cleanEmail, customer.phoneNumber);

    // Create session token and set cookie
    const sessionToken = createSessionToken(customer.uid, cleanEmail, customer.phoneNumber);
    const addresses = getCustomerAddresses(customer.uid);

    const response = NextResponse.json({
      success: true,
      isNewCustomer,
      customer,
      addresses,
      sessionToken,
    });

    response.cookies.set({
      name: SESSION_COOKIE_NAME,
      value: sessionToken,
      httpOnly: true,
      secure: isHttpsRequest(request),
      sameSite: "lax",
      maxAge: SESSION_MAX_AGE_SECONDS,
      path: "/",
    });

    return response;
  } catch (err: any) {
    console.error("[Email Firebase Session] Error:", err);
    return NextResponse.json(
      { error: "Failed to establish authenticated session." },
      { status: 500 }
    );
  }
}
