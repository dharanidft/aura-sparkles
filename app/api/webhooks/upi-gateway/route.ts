import { NextResponse } from "next/server";
import path from "path";
import { getAllStoredOrders, saveStoredOrder } from "@/lib/order-store";
import { withFileMutex } from "@/lib/json-store";
import { verifyUpiGatewayWebhookSignature, getUpiGatewayConfig } from "@/lib/upi-gateway";
import { dispatchOrderWhatsAppNotification } from "@/lib/whatsapp-notifications";
import { sendAdminOrderAlertEmail } from "@/lib/admin-alerts";
import { syncOrderToGoogleSheet } from "@/lib/google-sheets";
import { OrderAuditLogEntry } from "@/lib/upi-types";

export const runtime = "nodejs";
const ORDERS_FILE = path.join(process.cwd(), "data", "orders.json");

/**
 * Official Webhook Receiver for Self-Hosted UPI Gateway (upi-gateway-main).
 * Verifies HMAC-SHA256 signature in X-Signature header before processing events.
 * Fails closed when webhookSecret is not configured.
 */
export async function POST(request: Request) {
  try {
    const rawBody = await request.text();
    const signature = request.headers.get("x-signature") || request.headers.get("X-Signature");

    const config = getUpiGatewayConfig();

    // Fail closed if webhook secret is missing
    if (!config.webhookSecret) {
      console.error("[UPI Gateway Webhook] Rejecting webhook: UPI_GATEWAY_WEBHOOK_SECRET is not configured.");
      return NextResponse.json(
        { error: "Webhook verification secret is not configured." },
        { status: 500 }
      );
    }

    // Verify webhook authenticity
    const isValid = verifyUpiGatewayWebhookSignature(rawBody, signature);
    if (!isValid) {
      console.warn("[UPI Gateway Webhook] Invalid HMAC-SHA256 signature detected.");
      return NextResponse.json({ error: "Invalid signature" }, { status: 401 });
    }

    let payload: any = {};
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }

    const { event, data } = payload;
    if (!event || !data) {
      return NextResponse.json({ error: "Missing event or data payload" }, { status: 400 });
    }

    const clientOrderId = data.client_order_id;
    const gatewayOrderId = data.order_id;
    const utr = data.utr || data.submitted_utr || null;
    const amount = data.amount;

    console.log(`[UPI Gateway Webhook] Event '${event}' received for order '${clientOrderId || gatewayOrderId}'`);

    const result = await withFileMutex(ORDERS_FILE, async () => {
      const orders = getAllStoredOrders();
      const order = orders.find(
        (o) =>
          (clientOrderId && o.orderId.toUpperCase() === clientOrderId.toUpperCase()) ||
          (gatewayOrderId && o.gatewayOrderId === gatewayOrderId)
      );

      if (!order) {
        return { notFound: true as const };
      }

      const now = new Date().toISOString();
      const actionName = `UPI_GATEWAY_WEBHOOK_${String(event).toUpperCase().replace(/\./g, "_")}`;

      // Idempotency guard: if this exact event/state has already been recorded, no-op cleanly
      const alreadyApplied = (order.auditTrail || []).some(
        (a) =>
          a.action === actionName &&
          a.metadata?.gatewayOrderId === gatewayOrderId &&
          (a.metadata?.utr || null) === utr
      );

      if (alreadyApplied) {
        return {
          idempotentReplay: true as const,
          order,
          shouldNotifyPaid: false,
        };
      }

      const auditEntry: OrderAuditLogEntry = {
        id: `audit-${Date.now()}`,
        timestamp: now,
        action: actionName,
        changedByRole: "SYSTEM",
        author: "UPI Gateway Webhook",
        previousStatus: `${order.orderStatus} / ${order.paymentStatus}`,
        newStatus: "",
        notes: `Webhook event '${event}' processed. UTR: ${utr || "N/A"}`,
        metadata: { event, gatewayOrderId, amount, utr },
      };

      let shouldNotifyPaid = false;

      if (event === "order.paid") {
        const previousPaymentStatus = order.paymentStatus;
        if (previousPaymentStatus === "PAID" || previousPaymentStatus === "CONFIRMED") {
          return { idempotentReplay: true as const, order, shouldNotifyPaid: false };
        }

        order.paymentStatus = "PAID";
        order.orderStatus = "CONFIRMED";
        order.gatewayStatus = "paid";
        order.updatedAt = now;

        if (!order.proof) {
          order.proof = {
            orderId: order.orderId,
            transactionReference: utr || `GW-${gatewayOrderId || Date.now()}`,
            screenshotStoragePath: "",
            screenshotFileName: "verified_via_upi_gateway",
            screenshotMimeType: "application/json",
            fileSizeBytes: 0,
            submittedAt: now,
            verificationStatus: "VERIFIED",
            verifiedBy: "UPI_GATEWAY_WEBHOOK",
            verifiedAt: now,
            verificationNote: `Automated instant payment verification via UPI Gateway (${gatewayOrderId})`,
          };
        } else {
          order.proof.verificationStatus = "VERIFIED";
          order.proof.verifiedBy = "UPI_GATEWAY_WEBHOOK";
          order.proof.verifiedAt = now;
          if (utr) order.proof.transactionReference = utr;
        }

        auditEntry.newStatus = "CONFIRMED / PAID";
        order.auditTrail = order.auditTrail || [];
        order.auditTrail.push(auditEntry);

        saveStoredOrder(order);
        shouldNotifyPaid = true;
      } else if (event === "order.under_review") {
        if (order.paymentStatus === "PAID" || order.paymentStatus === "CONFIRMED") {
          return { idempotentReplay: true as const, order, shouldNotifyPaid: false };
        }
        order.paymentStatus = "PAYMENT_REVIEW";
        order.gatewayStatus = "review";
        order.updatedAt = now;
        if (utr && !order.proof) {
          order.proof = {
            orderId: order.orderId,
            transactionReference: utr,
            screenshotStoragePath: "",
            screenshotFileName: "submitted_via_upi_gateway",
            screenshotMimeType: "application/json",
            fileSizeBytes: 0,
            submittedAt: now,
            verificationStatus: "PENDING",
            verificationNote: "UTR submitted on UPI Gateway. Awaiting admin manual review.",
          };
        }
        auditEntry.newStatus = `${order.orderStatus} / PAYMENT_REVIEW`;
        order.auditTrail = order.auditTrail || [];
        order.auditTrail.push(auditEntry);
        saveStoredOrder(order);
      } else if (event === "order.expired") {
        if (order.paymentStatus === "PENDING_PAYMENT") {
          order.paymentStatus = "PAYMENT_EXPIRED";
          order.gatewayStatus = "expired";
          order.updatedAt = now;
          auditEntry.newStatus = `${order.orderStatus} / PAYMENT_EXPIRED`;
          order.auditTrail = order.auditTrail || [];
          order.auditTrail.push(auditEntry);
          saveStoredOrder(order);
        } else {
          return { idempotentReplay: true as const, order, shouldNotifyPaid: false };
        }
      }

      return { idempotentReplay: false as const, order, shouldNotifyPaid };
    });

    if ("notFound" in result) {
      console.warn(`[UPI Gateway Webhook] Order '${clientOrderId || gatewayOrderId}' not found in store.`);
      return NextResponse.json({ success: true, message: "Order not found in store" });
    }

    if (result.shouldNotifyPaid) {
      dispatchOrderWhatsAppNotification("PAYMENT_VERIFIED", result.order).catch((err) => {
        console.warn("[UPI Gateway Webhook] WhatsApp notification error:", err.message);
      });
      sendAdminOrderAlertEmail("PAYMENT_CONFIRMED", result.order).catch(() => {});
      syncOrderToGoogleSheet(result.order).catch(() => {});
    }

    return NextResponse.json({
      success: true,
      received: true,
      idempotentReplay: result.idempotentReplay,
      orderId: result.order.orderId,
      status: result.order.paymentStatus,
    });
  } catch (error: any) {
    console.error("[UPI Gateway Webhook] Error processing webhook:", error);
    return NextResponse.json({ error: error.message || "Webhook processing failure" }, { status: 500 });
  }
}

