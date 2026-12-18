import { NextResponse } from "next/server";
import crypto from "crypto";
import path from "path";
import { 
  getAllStoredOrders, 
  getStoredOrderById, 
  saveStoredOrder, 
  generateAuraOrderId, 
  generateAccessKey 
} from "@/lib/order-store";
import { withFileMutex, hydrateJsonFromCloud } from "@/lib/json-store";
import { 
  OrderPaymentStatus, 
  OrderLifecycleStatus, 
  StoredOrder, 
  OrderAuditLogEntry 
} from "@/lib/upi-types";
import { verifyAdminRequest } from "@/lib/security";
import { logAdminAction } from "@/lib/audit-logger";
import { getClientIp } from "@/lib/rate-limit";
import { 
  dispatchOrderWhatsAppNotification, 
  getAllWhatsAppMessages 
} from "@/lib/whatsapp-notifications";
import { getAllCustomers } from "@/lib/customer-store";
import { createShadowfaxShipment } from "@/lib/shadowfax";
import { 
  getAuthoritativeProducts, 
  decrementProductInventory, 
  restoreProductInventory 
} from "@/lib/product-store";

export const runtime = "nodejs";
const ORDERS_FILE = path.join(process.cwd(), "data", "orders.json");
const CUSTOMERS_FILE = path.join(process.cwd(), "data", "customers.json");

// GET all orders, messages, or customer CRM records
export async function GET(request: Request) {
  const auth = verifyAdminRequest(request);
  if (!auth.authorized) {
    return NextResponse.json({ error: "Unauthorized. Valid admin credentials required." }, { status: 401 });
  }

  await hydrateJsonFromCloud(ORDERS_FILE);
  await hydrateJsonFromCloud(CUSTOMERS_FILE);

  const { searchParams } = new URL(request.url);
  const type = searchParams.get("type");

  if (type === "whatsapp_messages") {
    const messages = getAllWhatsAppMessages();
    return NextResponse.json({ success: true, messages });
  }

  if (type === "customers") {
    const rawCustomers = getAllCustomers();
    const orders = getAllStoredOrders();

    // Compute live CRM metrics for each customer
    const customersWithMetrics = rawCustomers.map((cust) => {
      const customerOrders = orders.filter((o) => {
        const orderPhone = (o.customerDetails?.phone || "").replace(/\D/g, "");
        const custPhone = (cust.phoneNumber || "").replace(/\D/g, "");
        return (
          (o.customerUid && o.customerUid === cust.uid) ||
          (custPhone.length >= 10 && orderPhone.endsWith(custPhone.slice(-10))) ||
          (cust.email && o.customerDetails?.email?.toLowerCase() === cust.email.toLowerCase())
        );
      });

      const totalSpentPaise = customerOrders
        .filter((o) => o.paymentStatus === "PAID" || o.paymentStatus === "CONFIRMED")
        .reduce((sum, o) => sum + (o.totalPaise || 0), 0);

      const sorted = [...customerOrders].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
      const lastOrderAt = sorted[0]?.createdAt || cust.createdAt;

      return {
        ...cust,
        orderCount: customerOrders.length,
        totalSpentPaise,
        lastOrderAt,
        latestOrderId: sorted[0]?.orderId,
      };
    });

    return NextResponse.json({ success: true, customers: customersWithMetrics });
  }

  const orders = getAllStoredOrders();
  return NextResponse.json({
    success: true,
    orders,
  });
}

// POST to create a manual order (e.g. from Instagram, WhatsApp, Studio walk-in)
export async function POST(request: Request) {
  const auth = verifyAdminRequest(request);
  if (!auth.authorized) {
    return NextResponse.json({ error: "Unauthorized. Valid admin credentials required." }, { status: 401 });
  }

  try {
    const body = await request.json().catch(() => ({}));
    const { 
      customerDetails, 
      items, 
      paymentMethod = "UPI", 
      paymentStatus = "CONFIRMED", 
      orderStatus = "Confirmed", 
      source = "INSTAGRAM",
      notes,
      discountPaise = 0,
      shippingPaise = 0,
      sendWhatsAppNotification = true
    } = body;

    if (!customerDetails || !customerDetails.fullName || !customerDetails.phone) {
      return NextResponse.json({ error: "Customer name and phone number are required." }, { status: 400 });
    }

    if (!items || !Array.isArray(items) || items.length === 0) {
      return NextResponse.json({ error: "At least one order product must be selected." }, { status: 400 });
    }

    // Build validated items from authoritative catalogue
    const authoritativeProducts = getAuthoritativeProducts();
    let subtotalPaise = 0;
    const validatedItems: StoredOrder["items"] = [];
    const inventoryLines: Array<{ productId: string; quantity: number }> = [];

    for (const item of items) {
      const targetId = item.productId || item.product?.id;
      const p = authoritativeProducts.find((prod) => prod.id === targetId);
      const unitPrice = item.unitPrice || p?.price || 249;
      const unitPricePaise = Math.round(unitPrice * 100);
      const qty = Math.max(1, parseInt(item.quantity || 1, 10));
      subtotalPaise += unitPricePaise * qty;

      const baseProduct = p || authoritativeProducts[0];
      const productObj = {
        ...baseProduct,
        id: targetId || baseProduct.id,
        name: item.name || baseProduct.name,
        price: unitPrice,
      };

      if (p) {
        inventoryLines.push({ productId: p.id, quantity: qty });
      }

      validatedItems.push({
        product: productObj,
        quantity: qty,
        selectedVariant: item.selectedVariant || productObj.sizeVariant || "Standard",
      });
    }

    const totalPaise = Math.max(0, subtotalPaise + shippingPaise - discountPaise);
    const normalizedOrderStatus = (String(orderStatus).toUpperCase() === "CONFIRMED" ? "CONFIRMED" : orderStatus) as OrderLifecycleStatus;
    const accessKey = generateAccessKey();
    const now = new Date().toISOString();

    const storedOrder = await withFileMutex(ORDERS_FILE, async () => {
      if (normalizedOrderStatus !== "CANCELLED" && inventoryLines.length > 0) {
        // Deduct available stock without blocking manual studio overrides if low
        decrementProductInventory(inventoryLines);
      }

      const orderId = generateAuraOrderId();
      const orderRecord: StoredOrder = {
        orderId,
        customerDetails: {
          fullName: customerDetails.fullName,
          email: customerDetails.email || "",
          phone: customerDetails.phone,
          addressLine1: customerDetails.addressLine1 || "Studio Direct Pickup / Not specified",
          addressLine2: customerDetails.addressLine2 || "",
          landmark: customerDetails.landmark || "",
          city: customerDetails.city || "Chennai",
          state: customerDetails.state || "Tamil Nadu",
          pincode: (customerDetails.pincode || "600095").replace(/\D/g, "").slice(0, 6),
        },
        items: validatedItems,
        subtotalPaise,
        shippingPaise,
        discountPaise,
        totalPaise,
        currency: "INR",
        paymentMethod,
        paymentStatus: paymentStatus as OrderPaymentStatus,
        orderStatus: normalizedOrderStatus,
        source,
        createdAt: now,
        updatedAt: now,
        accessKey,
        auditTrail: [
          {
            id: `AUDIT-${crypto.randomBytes(4).toString("hex")}`,
            timestamp: now,
            action: "MANUAL_ORDER_CREATED",
            changedByRole: "ADMIN",
            author: auth.username,
            newStatus: normalizedOrderStatus,
            notes: notes || `Manual order created via Admin Dashboard (Source: ${source})`,
          },
        ],
        adminAuditLog: [
          {
            action: "MANUAL_ORDER_CREATED",
            admin: auth.username,
            timestamp: now,
            previousStatus: "PENDING_PAYMENT",
            newStatus: paymentStatus as OrderPaymentStatus,
            reason: `Manual order created (Source: ${source})`,
          },
        ],
      };

      saveStoredOrder(orderRecord);
      return orderRecord;
    });

    const orderId = storedOrder.orderId;

    logAdminAction({
      action: "MANUAL_ORDER_CREATED",
      adminUser: auth.username,
      ip: getClientIp(request),
      targetResource: `order:${orderId}`,
      details: { source, totalPaise, customerPhone: customerDetails.phone },
    });

    // Optionally dispatch WhatsApp notification
    if (sendWhatsAppNotification) {
      const notifType = (paymentStatus === "CONFIRMED" || paymentStatus === "PAID") ? "PAYMENT_VERIFIED" : "ORDER_PLACED";
      dispatchOrderWhatsAppNotification(notifType, storedOrder).catch((err) => {
        console.warn("[Admin Manual Order] WhatsApp dispatch failed:", err.message);
      });
    }

    return NextResponse.json({
      success: true,
      message: `Manual order ${orderId} created successfully.`,
      order: storedOrder,
    });
  } catch (error: any) {
    console.error("[Admin Manual Order] Error creating order:", error);
    return NextResponse.json({ error: error.message || "Failed to create manual order." }, { status: 500 });
  }
}

// PATCH to update payment status, order lifecycle, verification, or shipment
export async function PATCH(request: Request) {
  const auth = verifyAdminRequest(request);
  if (!auth.authorized) {
    return NextResponse.json({ error: "Unauthorized. Valid admin credentials required." }, { status: 401 });
  }

  try {
    const body = await request.json().catch(() => ({}));
    let { 
      orderId, 
      newPaymentStatus, 
      newOrderStatus, 
      verificationNote, 
      adminName, 
      shipment,
      createShadowfaxShipment: shouldCreateShadowfax
    } = body;

    if (!orderId) {
      return NextResponse.json({ error: "Order ID is required." }, { status: 400 });
    }

    await hydrateJsonFromCloud(ORDERS_FILE);

    if (shouldCreateShadowfax) {
      const existingOrder = getStoredOrderById(orderId);
      if (!existingOrder) {
        return NextResponse.json({ error: "Order not found." }, { status: 404 });
      }
      const sfx = await createShadowfaxShipment(existingOrder);
      if (!sfx.success) {
        return NextResponse.json({ error: sfx.error || "Shadowfax shipment creation failed." }, { status: 502 });
      }
      newOrderStatus = "SHIPPED";
      shipment = {
        courierName: "Shadowfax",
        awbNumber: sfx.awbNumber || existingOrder.orderId,
        trackingUrl: sfx.trackingUrl || "",
      };
    }

    const patchResult = await withFileMutex(ORDERS_FILE, async () => {
      const order = getStoredOrderById(orderId);
      if (!order) {
        return { error: "Order not found.", status: 404 as const };
      }

      const now = new Date().toISOString();
      const author = adminName || auth.username || "Administrator";
      const previousPaymentStatus = order.paymentStatus;
      const previousOrderStatus = order.orderStatus;
      let paymentVerifiedJustNow = false;
      let orderStatusChanged = false;

      // 1. Payment status transition
      if (newPaymentStatus && newPaymentStatus !== previousPaymentStatus) {
        order.paymentStatus = newPaymentStatus as OrderPaymentStatus;

        // If payment is approved/verified, automatically advance orderStatus to CONFIRMED
        if (newPaymentStatus === "PAID" || newPaymentStatus === "CONFIRMED") {
          order.orderStatus = "CONFIRMED";
          paymentVerifiedJustNow = true;
        }

        if (order.proof) {
          order.proof.verificationNote = verificationNote || order.proof.verificationNote;
          if (newPaymentStatus === "PAID" || newPaymentStatus === "CONFIRMED") {
            order.proof.verificationStatus = "VERIFIED";
            order.proof.verifiedBy = author;
            order.proof.verifiedAt = now;
          } else if (newPaymentStatus === "PAYMENT_REJECTED") {
            order.proof.verificationStatus = "REJECTED";
            order.proof.verifiedBy = author;
            order.proof.verifiedAt = now;
          }
        }
      }

      // 2. Order lifecycle transition
      if (newOrderStatus && newOrderStatus !== previousOrderStatus) {
        order.orderStatus = newOrderStatus as OrderLifecycleStatus;
        orderStatusChanged = true;

        const prevUpper = String(previousOrderStatus || "").toUpperCase();
        const nextUpper = String(newOrderStatus || "").toUpperCase();
        const lineItems = (order.items || []).map((i: any) => ({
          productId: i.product?.id || i.productId,
          quantity: i.quantity || 1,
        })).filter((li) => Boolean(li.productId));

        if (prevUpper !== "CANCELLED" && nextUpper === "CANCELLED") {
          restoreProductInventory(lineItems);
        } else if (prevUpper === "CANCELLED" && nextUpper !== "CANCELLED") {
          decrementProductInventory(lineItems);
        }
      }

      // 3. Shipment assignment / update
      if (shipment) {
        order.shipment = {
          courierName: shipment.courierName || "Shiprocket",
          awbNumber: shipment.awbNumber || "",
          trackingUrl: shipment.trackingUrl || "",
          shippedAt: shipment.shippedAt || now,
          pickupScheduledAt: shipment.pickupScheduledAt,
          estimatedDeliveryDate: shipment.estimatedDeliveryDate,
          deliveredAt: shipment.deliveredAt,
          currentCourierStatus: shipment.currentCourierStatus || "In Transit",
        };
        if (newOrderStatus !== "DELIVERED") {
          order.orderStatus = "SHIPPED";
          orderStatusChanged = true;
        }
      }

      order.updatedAt = now;

      // 4. Record audit entry
      if (!order.auditTrail) {
        order.auditTrail = [];
      }
      const auditEntry: OrderAuditLogEntry = {
        id: `AUDIT-${crypto.randomBytes(4).toString("hex")}`,
        timestamp: now,
        action: `STATUS_CHANGE_${order.orderStatus}`,
        changedByRole: "ADMIN",
        author,
        previousStatus: `${previousOrderStatus} / ${previousPaymentStatus}`,
        newStatus: `${order.orderStatus} / ${order.paymentStatus}`,
        reason: verificationNote || `Updated by ${author}`,
        notes: verificationNote,
        metadata: { newPaymentStatus, newOrderStatus, shipment },
      };
      order.auditTrail.unshift(auditEntry);

      // Keep legacy adminAuditLog populated for backwards compatibility
      if (!order.adminAuditLog) order.adminAuditLog = [];
      order.adminAuditLog.push({
        action: `STATUS_CHANGED_TO_${order.orderStatus}`,
        admin: author,
        timestamp: now,
        previousStatus: previousPaymentStatus,
        newStatus: order.paymentStatus,
        reason: verificationNote || `Updated by ${author}`,
      });

      saveStoredOrder(order);
      return {
        order,
        author,
        previousOrderStatus,
        previousPaymentStatus,
        paymentVerifiedJustNow,
        orderStatusChanged,
      };
    });

    if ("error" in patchResult) {
      return NextResponse.json({ error: patchResult.error }, { status: patchResult.status });
    }

    const { order, author, previousOrderStatus, previousPaymentStatus, paymentVerifiedJustNow, orderStatusChanged } = patchResult;

    logAdminAction({
      action: `ORDER_UPDATED_${order.orderId}`,
      adminUser: author,
      ip: getClientIp(request),
      targetResource: `order:${orderId}`,
      details: { 
        previousOrderStatus, 
        newOrderStatus: order.orderStatus, 
        previousPaymentStatus, 
        newPaymentStatus: order.paymentStatus,
        verificationNote 
      },
    });

    // 5. WhatsApp Event-Driven Trigger
    // Payment verified notification fires ONLY when payment status changed to PAID / CONFIRMED
    if (paymentVerifiedJustNow) {
      dispatchOrderWhatsAppNotification("PAYMENT_VERIFIED", order, { notes: verificationNote }).catch((err) => {
        console.warn("[Admin WhatsApp Event] PAYMENT_VERIFIED notification error:", err.message);
      });
    } else if (orderStatusChanged) {
      if (order.orderStatus === "PACKED") {
        dispatchOrderWhatsAppNotification("ORDER_PACKED", order).catch((err) => {
          console.warn("[Admin WhatsApp Event] ORDER_PACKED notification error:", err.message);
        });
      } else if (order.orderStatus === "SHIPPED") {
        dispatchOrderWhatsAppNotification("COURIER_DISPATCHED", order, {
          courier: order.shipment?.courierName,
          awb: order.shipment?.awbNumber,
          trackingUrl: order.shipment?.trackingUrl,
        }).catch((err) => {
          console.warn("[Admin WhatsApp Event] COURIER_DISPATCHED notification error:", err.message);
        });
      } else if (order.orderStatus === "OUT_FOR_DELIVERY") {
        dispatchOrderWhatsAppNotification("OUT_FOR_DELIVERY", order).catch((err) => {
          console.warn("[Admin WhatsApp Event] OUT_FOR_DELIVERY notification error:", err.message);
        });
      } else if (order.orderStatus === "DELIVERED") {
        dispatchOrderWhatsAppNotification("DELIVERED", order).catch((err) => {
          console.warn("[Admin WhatsApp Event] DELIVERED notification error:", err.message);
        });
      }
    }

    console.log(`[Admin Order Update] ${orderId}: Payment=${order.paymentStatus}, Lifecycle=${order.orderStatus} by ${author}`);

    return NextResponse.json({
      success: true,
      orderId: order.orderId,
      order,
    });
  } catch (error: any) {
    console.error("[Admin Order Update] Error updating order:", error);
    return NextResponse.json({ error: error.message || "Failed to update order status." }, { status: 500 });
  }
}
