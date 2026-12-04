import { NextResponse } from "next/server";
import { normalizePhoneNumber, verifyOtp } from "@/lib/otp-service";
import { verifyFirebaseIdToken } from "@/lib/firebase-server";
import { 
  getCustomerByPhone, 
  getCustomerByEmail,
  saveCustomer, 
  generateCustomerUid, 
  getCustomerAddresses, 
  linkOrdersToCustomer 
} from "@/lib/customer-store";
import { createSessionToken, SESSION_COOKIE_NAME, SESSION_MAX_AGE_SECONDS } from "@/lib/session";
import { isHttpsRequest } from "@/lib/security";
import { Customer } from "@/lib/customer-types";

export const runtime = "nodejs";

export async function POST(request: Request) {
  try {
    const body = await request.json().catch(() => ({}));
    const email = body.email;
    const phoneNumber = body.phoneNumber || body.phone;
    const otpCode = body.otpCode || body.otp;
    const countryCode = body.countryCode || "+91";
    const displayName = body.displayName;
    const firebaseIdToken = body.firebaseIdToken || body.idToken;
    const rawFirebasePhone = body.firebasePhone;
    const msg91AccessToken = body.msg91AccessToken;

    // ──────────────────────────────────────────────────────────────────────────
    // Scenario A: Email OTP Verification
    // ──────────────────────────────────────────────────────────────────────────
    if (email && typeof email === "string" && email.includes("@")) {
      const cleanEmail = email.trim().toLowerCase();
      if (!otpCode) {
        return NextResponse.json(
          { error: "Email address and 6-digit verification code are required." },
          { status: 400 }
        );
      }

      const verification = verifyOtp(cleanEmail, otpCode.toString().trim());
      if (!verification.valid) {
        return NextResponse.json(
          { error: verification.error || "Invalid verification code." },
          { status: 400 }
        );
      }

      const now = new Date().toISOString();
      let customer = getCustomerByEmail(cleanEmail);
      let isNewCustomer = false;

      if (!customer) {
        isNewCustomer = true;
        const uid = generateCustomerUid();
        customer = {
          uid,
          email: cleanEmail,
          emailVerified: true,
          displayName: (displayName || "").trim() || cleanEmail.split("@")[0].replace(/[._-]/g, " ").replace(/\b\w/g, (c: string) => c.toUpperCase()),
          createdAt: now,
          updatedAt: now,
          lastLoginAt: now,
          accountStatus: "ACTIVE",
        };
        saveCustomer(customer);
      } else {
        customer.lastLoginAt = now;
        customer.emailVerified = true;
        if (displayName && (!customer.displayName || customer.displayName === "Aura Customer")) {
          customer.displayName = displayName.trim();
        }
        customer.updatedAt = now;
        saveCustomer(customer);
      }

      linkOrdersToCustomer(customer.uid, cleanEmail);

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
    }

    // ──────────────────────────────────────────────────────────────────────────
    // Scenario B: Mobile Phone OTP Verification
    // ──────────────────────────────────────────────────────────────────────────
    let targetPhone = "";
    let verifiedFirebaseUid: string | undefined;

    // 1. Verification Mode: Server-side Firebase ID token verification
    if (firebaseIdToken) {
      const tokenCheck = await verifyFirebaseIdToken(String(firebaseIdToken));
      if (!tokenCheck.valid || !tokenCheck.user?.phoneNumber) {
        return NextResponse.json(
          { error: tokenCheck.error || "Invalid or unverified Firebase phone token." },
          { status: 401 }
        );
      }
      targetPhone = normalizePhoneNumber(tokenCheck.user.phoneNumber, countryCode);
      verifiedFirebaseUid = tokenCheck.user.uid;
    } else if (msg91AccessToken) {
      // 1b. Server-side MSG91 Widget access-token verification
      const authkey = process.env.MSG91_AUTH_KEY || process.env.NEXT_PUBLIC_MSG91_TOKEN_AUTH;
      if (!authkey || !phoneNumber) {
        return NextResponse.json(
          { error: "MSG91 verification is not configured on the server." },
          { status: 500 }
        );
      }
      const verifyRes = await fetch("https://control.msg91.com/api/v5/widget/verifyAccessToken", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          authkey,
          "access-token": String(msg91AccessToken),
        }),
      });
      const verifyData = await verifyRes.json().catch(() => ({}));
      if (!verifyRes.ok || verifyData.type !== "success") {
        return NextResponse.json(
          { error: verifyData.message || "Invalid or expired MSG91 verification token." },
          { status: 401 }
        );
      }
      targetPhone = normalizePhoneNumber(phoneNumber, countryCode);
    } else if (rawFirebasePhone) {
      // Reject unverified raw client claims to prevent account takeover
      return NextResponse.json(
        { error: "Missing verifiable Firebase ID token for phone authentication." },
        { status: 401 }
      );
    } else {
      // 2. Server OTP verification
      if (!phoneNumber || !otpCode) {
        return NextResponse.json(
          { error: "Phone number and 6-digit verification code are required." },
          { status: 400 }
        );
      }

      targetPhone = normalizePhoneNumber(phoneNumber, countryCode);
      const verification = verifyOtp(targetPhone, otpCode.toString().trim());

      if (!verification.valid) {
        return NextResponse.json(
          { error: verification.error || "Invalid verification code." },
          { status: 400 }
        );
      }
    }

    // 3. Retrieve or create customer profile
    const now = new Date().toISOString();
    const existingCustomer = getCustomerByPhone(targetPhone);
    let isNewCustomer = false;
    let customer: Customer;

    if (!existingCustomer) {
      isNewCustomer = true;
      const uid = verifiedFirebaseUid || generateCustomerUid();
      customer = {
        uid,
        phoneNumber: targetPhone,
        displayName: (displayName || "").trim() || "Aura Customer",
        createdAt: now,
        updatedAt: now,
        lastLoginAt: now,
        accountStatus: "ACTIVE",
      };
      saveCustomer(customer);
    } else {
      // Existing customer login
      customer = existingCustomer;
      customer.lastLoginAt = now;
      if (displayName && (!customer.displayName || customer.displayName === "Aura Customer")) {
        customer.displayName = displayName.trim();
      }
      customer.updatedAt = now;
      saveCustomer(customer);
    }

    // 4. Link any past guest orders matching this customer's email or mobile number
    linkOrdersToCustomer(customer.uid, customer.email, customer.phoneNumber);

    // 5. Generate signed cryptographic session token
    const sessionToken = createSessionToken(customer.uid, customer.email || customer.phoneNumber || "", customer.phoneNumber);

    // 6. Fetch saved addresses
    const addresses = getCustomerAddresses(customer.uid);

    // 7. Prepare response and set HTTP-only cookie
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

    console.log(`[Aura Auth] Customer authenticated: ${customer.uid} (${customer.phoneNumber})`);
    return response;
  } catch (err: any) {
    console.error("[Aura Auth] Verify OTP error:", err);
    return NextResponse.json(
      { error: err.message || "An unexpected error occurred during verification." },
      { status: 500 }
    );
  }
}
