import crypto from "crypto";
import { StoredOrder } from "./upi-types";

let cachedSheetsToken: { token: string; expiresAt: number } | null = null;

async function getGoogleSheetsAccessToken(): Promise<string | null> {
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL?.trim();
  const privateKey = process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, "\n");
  if (!clientEmail || !privateKey) return null;

  const now = Math.floor(Date.now() / 1000);
  if (cachedSheetsToken && cachedSheetsToken.expiresAt > now + 60) {
    return cachedSheetsToken.token;
  }

  try {
    const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
    const claim = Buffer.from(
      JSON.stringify({
        iss: clientEmail,
        scope: "https://www.googleapis.com/auth/spreadsheets",
        aud: "https://oauth2.googleapis.com/token",
        iat: now,
        exp: now + 3600,
      })
    ).toString("base64url");

    const sig = crypto
      .createSign("RSA-SHA256")
      .update(`${header}.${claim}`)
      .sign(privateKey, "base64url");

    const res = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${header}.${claim}.${sig}`,
    });
    if (!res.ok) return null;
    const data = await res.json();
    if (!data.access_token) return null;

    cachedSheetsToken = {
      token: data.access_token,
      expiresAt: now + (Number(data.expires_in) || 3600),
    };
    return cachedSheetsToken.token;
  } catch (err) {
    console.warn("[Google Sheets] Failed to mint access token:", err);
    return null;
  }
}

function formatOrderRow(order: StoredOrder): string[] {
  const addr = order.customerDetails;
  const fullAddress = [
    addr?.addressLine1,
    addr?.addressLine2,
    addr?.city,
    addr?.state,
    addr?.pincode,
  ]
    .filter(Boolean)
    .join(", ");

  const itemsSummary = (order.items || [])
    .map((item) => {
      const name = item.product?.name || "Product";
      return `${name}${item.selectedVariant ? ` (${item.selectedVariant})` : ""} x${item.quantity}`;
    })
    .join("; ");

  const totalInr = Math.round(order.totalPaise / 100).toString();
  const utrRef = order.proof?.transactionReference || order.gatewayOrderId || "";

  return [
    order.orderId,
    order.createdAt,
    addr?.fullName || "Guest",
    addr?.phone || "",
    addr?.email || "",
    fullAddress,
    itemsSummary,
    totalInr,
    order.paymentMethod || "UPI",
    order.paymentStatus,
    String(order.orderStatus),
    utrRef,
  ];
}

/**
 * Upserts an order row into the configured Google Sheet (`GOOGLE_SHEET_ID`).
 * Share the Google Sheet with `FIREBASE_CLIENT_EMAIL` as Editor.
 */
export async function syncOrderToGoogleSheet(order: StoredOrder): Promise<void> {
  const sheetId = process.env.GOOGLE_SHEET_ID?.trim();
  if (!sheetId) return;

  const token = await getGoogleSheetsAccessToken();
  if (!token) return;

  const headers = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
  };
  const baseUrl = `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(sheetId)}`;
  const row = formatOrderRow(order);

  try {
    // 1. Read column A to check if header or Order ID already exists
    const colRes = await fetch(`${baseUrl}/values/A:A`, { headers, cache: "no-store" });
    const colData = colRes.ok ? await colRes.json().catch(() => ({})) : {};
    const existingIds: string[] = Array.isArray(colData.values)
      ? colData.values.map((r: string[]) => String(r?.[0] || ""))
      : [];

    if (existingIds.length === 0) {
      await fetch(`${baseUrl}/values/A1:L1?valueInputOption=USER_ENTERED`, {
        method: "PUT",
        headers,
        body: JSON.stringify({
          values: [[
            "Order ID",
            "Created At",
            "Customer Name",
            "Phone",
            "Email",
            "Address",
            "Items",
            "Total (INR)",
            "Payment Method",
            "Payment Status",
            "Order Status",
            "UTR / Ref",
          ]],
        }),
      });
    }

    const rowIdx = existingIds.findIndex((id) => id === order.orderId);
    if (rowIdx >= 0) {
      const rowNum = rowIdx + 1;
      await fetch(`${baseUrl}/values/A${rowNum}:L${rowNum}?valueInputOption=USER_ENTERED`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ values: [row] }),
      });
    } else {
      await fetch(`${baseUrl}/values/A:L:append?valueInputOption=USER_ENTERED`, {
        method: "POST",
        headers,
        body: JSON.stringify({ values: [row] }),
      });
    }
  } catch (err) {
    console.warn("[Google Sheets] Order sync failed:", err);
  }
}
