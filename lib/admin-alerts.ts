import { StoredOrder } from "./upi-types";
import { sendTransactionalEmail } from "./email-delivery";
import { escapeHtml } from "./sanitize";

const DEFAULT_ADMIN_ALERT_RECIPIENTS = [
  "aurasparkles21@gmail.com",
  "contact@aurasparkles.com",
];

function getAdminAlertRecipients(): string[] {
  const configured = process.env.ADMIN_ALERT_EMAILS?.trim();
  if (!configured) return DEFAULT_ADMIN_ALERT_RECIPIENTS;
  const parsed = configured
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e.includes("@"));
  return parsed.length > 0 ? Array.from(new Set(parsed)) : DEFAULT_ADMIN_ALERT_RECIPIENTS;
}

export type AdminAlertEventType =
  | "NEW_ORDER"
  | "PAYMENT_PROOF_UPLOADED"
  | "PAYMENT_CONFIRMED";

/**
 * Dispatches instant HTML + text email alerts to store administrators when a new
 * order is placed, UPI payment proof is uploaded, or payment is confirmed.
 * Never throws so customer checkout/upload flows are never blocked.
 */
export async function sendAdminOrderAlertEmail(
  event: AdminAlertEventType,
  order: StoredOrder
): Promise<void> {
  try {
    const recipients = getAdminAlertRecipients();
    const totalRupees = `₹${Math.round(order.totalPaise / 100).toLocaleString("en-IN")}`;
    const adminUrl = `${(process.env.NEXT_PUBLIC_APP_URL || "https://www.aurasparkles.com").replace(/\/$/, "")}/admin`;

    const subjectPrefix =
      event === "NEW_ORDER"
        ? `New Order ${order.orderId} (${totalRupees})`
        : event === "PAYMENT_PROOF_UPLOADED"
          ? `UPI Proof Uploaded — ${order.orderId} (${totalRupees})`
          : `Payment Confirmed — ${order.orderId} (${totalRupees})`;

    const itemsRowsHtml = (order.items || [])
      .map((item) => {
        const itemName = item.product?.name || "Product";
        const unitPrice = item.product?.price || 0;
        return `<tr>
            <td style="padding:6px 8px;border-bottom:1px solid #EAE0D5;">${escapeHtml(itemName)}${item.selectedVariant ? ` (${escapeHtml(item.selectedVariant)})` : ""}</td>
            <td style="padding:6px 8px;border-bottom:1px solid #EAE0D5;text-align:center;">${item.quantity}</td>
            <td style="padding:6px 8px;border-bottom:1px solid #EAE0D5;text-align:right;">₹${Math.round(unitPrice * item.quantity).toLocaleString("en-IN")}</td>
          </tr>`;
      })
      .join("");

    const itemsText = (order.items || [])
      .map((item) => {
        const itemName = item.product?.name || "Product";
        const unitPrice = item.product?.price || 0;
        return `- ${itemName}${item.selectedVariant ? ` (${item.selectedVariant})` : ""} x ${item.quantity} = ₹${Math.round(unitPrice * item.quantity).toLocaleString("en-IN")}`;
      })
      .join("\n");

    const addr = order.customerDetails;
    const addressLine = [
      addr?.addressLine1,
      addr?.addressLine2,
      addr?.city,
      addr?.state,
      addr?.pincode,
    ]
      .filter(Boolean)
      .join(", ");

    const utrRef =
      order.proof?.transactionReference ||
      order.gatewayOrderId ||
      "";
    const utrLine = utrRef
      ? `<p style="margin:6px 0;"><strong>UTR / Ref:</strong> ${escapeHtml(utrRef)}</p>`
      : "";

    const html = `
      <div style="font-family:Georgia,serif;max-width:620px;margin:0 auto;background:#FAF7F2;padding:24px;border-radius:16px;border:1px solid #EAE0D5;color:#282522;">
        <h2 style="margin:0 0 8px;color:#452638;">${escapeHtml(subjectPrefix)}</h2>
        <p style="margin:0 0 16px;font-size:13px;color:#766E65;">
          Event: <strong>${escapeHtml(event)}</strong> · Method: <strong>${escapeHtml(order.paymentMethod || "UPI")}</strong> · Payment: <strong>${escapeHtml(order.paymentStatus)}</strong> · Order: <strong>${escapeHtml(order.orderStatus)}</strong>
        </p>
        <div style="background:#FFFFFF;padding:16px;border-radius:12px;border:1px solid #EAE0D5;font-size:13px;margin-bottom:16px;">
          <p style="margin:4px 0;"><strong>Customer:</strong> ${escapeHtml(addr?.fullName || "Guest")}</p>
          <p style="margin:4px 0;"><strong>Phone:</strong> ${escapeHtml(addr?.phone || "N/A")}</p>
          <p style="margin:4px 0;"><strong>Email:</strong> ${escapeHtml(addr?.email || "N/A")}</p>
          <p style="margin:4px 0;"><strong>Address:</strong> ${escapeHtml(addressLine || "N/A")}</p>
          ${utrLine}
        </div>
        <table style="width:100%;border-collapse:collapse;background:#FFFFFF;border-radius:12px;overflow:hidden;font-size:13px;margin-bottom:18px;">
          <thead>
            <tr style="background:#F4EBE1;color:#452638;">
              <th style="padding:8px;text-align:left;">Item</th>
              <th style="padding:8px;text-align:center;">Qty</th>
              <th style="padding:8px;text-align:right;">Total</th>
            </tr>
          </thead>
          <tbody>${itemsRowsHtml}</tbody>
        </table>
        <p style="text-align:center;margin:0;">
          <a href="${adminUrl}" style="display:inline-block;background:#452638;color:#FFFFFF;text-decoration:none;padding:12px 24px;border-radius:10px;font-size:12px;font-weight:600;letter-spacing:0.1em;text-transform:uppercase;">
            Open Admin Dashboard
          </a>
        </p>
      </div>
    `;

    const text = [
      `AURA SPARKLES — ${subjectPrefix}`,
      `Event: ${event} | Method: ${order.paymentMethod || "UPI"} | Payment: ${order.paymentStatus} | Order: ${order.orderStatus}`,
      `Customer: ${addr?.fullName || "Guest"} | Phone: ${addr?.phone || "N/A"} | Email: ${addr?.email || "N/A"}`,
      `Address: ${addressLine || "N/A"}`,
      utrRef ? `UTR / Ref: ${utrRef}` : "",
      "",
      "Items:",
      itemsText,
      "",
      `Manage Order: ${adminUrl}`,
    ]
      .filter(Boolean)
      .join("\n");

    await Promise.allSettled([
      ...recipients.map((to) =>
        sendTransactionalEmail({
          to,
          subject: `[Aura Admin] ${subjectPrefix}`,
          html,
          text,
          logTag: "[Aura Admin Alert]",
        })
      ),
      sendAdminOrderSmsAlert(event, order, totalRupees),
      sendAdminOrderWhatsAppAlert(event, order, totalRupees, itemsText, addressLine, utrRef),
    ]);
  } catch (err) {
    console.warn("[Aura Admin Alert] Failed to send admin alert:", err);
  }
}

async function sendAdminOrderSmsAlert(
  event: AdminAlertEventType,
  order: StoredOrder,
  totalRupees: string
): Promise<void> {
  const authKey = process.env.MSG91_AUTH_KEY?.trim();
  const adminPhone = (process.env.ADMIN_ALERT_PHONE || "919840022902").replace(/\D/g, "");
  if (!authKey || !adminPhone) return;

  const customerName = order.customerDetails?.fullName || "Guest";
  const smsText = `Aura Sparkles ${event}: Order ${order.orderId} (${totalRupees}) by ${customerName}. Check /admin.`;

  try {
    const flowId = process.env.MSG91_ADMIN_FLOW_ID?.trim();
    if (flowId) {
      await fetch("https://control.msg91.com/api/v5/flow/", {
        method: "POST",
        headers: {
          authkey: authKey,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          template_id: flowId,
          recipients: [
            {
              mobiles: adminPhone,
              order_id: order.orderId,
              amount: totalRupees,
              customer: customerName,
              event,
            },
          ],
        }),
      });
    } else {
      const url = new URL("https://api.msg91.com/api/sendhttp.php");
      url.searchParams.set("authkey", authKey);
      url.searchParams.set("mobiles", adminPhone);
      url.searchParams.set("message", smsText);
      url.searchParams.set("sender", process.env.MSG91_SENDER_ID || "AURASP");
      url.searchParams.set("route", "4");
      url.searchParams.set("country", "91");
      await fetch(url.toString());
    }
  } catch (err) {
    console.warn("[Aura Admin SMS Alert] Failed:", err);
  }
}

async function sendAdminOrderWhatsAppAlert(
  event: AdminAlertEventType,
  order: StoredOrder,
  totalRupees: string,
  itemsText: string,
  addressLine: string,
  utrRef: string
): Promise<void> {
  const adminPhone = (process.env.ADMIN_ALERT_PHONE || "919840022902").replace(/\D/g, "");
  if (!adminPhone) return;

  const customerName = order.customerDetails?.fullName || "Guest";
  const customerPhone = order.customerDetails?.phone || "N/A";
  const messageText = [
    `*Aura Sparkles — ${event}*`,
    `Order: *${order.orderId}* (${totalRupees})`,
    `Customer: ${customerName} (${customerPhone})`,
    `Payment: ${order.paymentMethod || "UPI"} / ${order.paymentStatus}`,
    utrRef ? `UTR: ${utrRef}` : "",
    addressLine ? `Address: ${addressLine}` : "",
    itemsText ? `\nItems:\n${itemsText}` : "",
  ]
    .filter(Boolean)
    .join("\n");

  try {
    // 1. Meta WhatsApp Cloud API
    const metaToken = process.env.WHATSAPP_ACCESS_TOKEN?.trim();
    const metaPhoneId = process.env.WHATSAPP_PHONE_NUMBER_ID?.trim();
    if (metaToken && metaPhoneId) {
      const res = await fetch(`https://graph.facebook.com/v21.0/${metaPhoneId}/messages`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${metaToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          messaging_product: "whatsapp",
          to: adminPhone,
          type: "text",
          text: { body: messageText },
        }),
      });
      if (res.ok) return;
      console.warn("[Aura Admin WhatsApp Alert] Meta Cloud API failed:", res.status, await res.text().catch(() => ""));
    }

    // 2. OpenWA Gateway
    const openwaUrl = (process.env.OPENWA_BASE_URL || process.env.OPENWA_URL || "").replace(/\/+$/, "");
    if (openwaUrl) {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (process.env.OPENWA_API_KEY) {
        headers["Authorization"] = `Bearer ${process.env.OPENWA_API_KEY}`;
        headers["X-API-Key"] = process.env.OPENWA_API_KEY;
      }
      const sessionId = process.env.OPENWA_SESSION_ID || "aura";
      await fetch(`${openwaUrl}/api/sessions/${sessionId}/messages/send-text`, {
        method: "POST",
        headers,
        body: JSON.stringify({ chatId: `${adminPhone}@c.us`, text: messageText }),
      });
    }
  } catch (err) {
    console.warn("[Aura Admin WhatsApp Alert] Failed:", err);
  }
}
