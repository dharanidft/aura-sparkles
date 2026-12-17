import { NextResponse } from "next/server";
import path from "path";
import crypto from "crypto";
import { AVAILABLE_COUPONS } from "@/lib/products-data";
import { getAuthoritativeProducts, decrementProductInventory } from "@/lib/product-store";
import { calculateOrderTotals } from "@/lib/shipping";
import { generateAuraOrderId, generateAccessKey, saveStoredOrder } from "@/lib/order-store";
import { withFileMutex } from "@/lib/json-store";
import { StoredOrder } from "@/lib/upi-types";
import { ShippingAddress } from "@/lib/types";
import { sanitizeText, sanitizeEmail, sanitizePhone } from "@/lib/sanitize";
import { checkRateLimit, getClientIp, createRateLimitResponse } from "@/lib/rate-limit";
import { getAuthenticatedCustomerFromRequest } from "@/lib/session";
import { dispatchOrderWhatsAppNotification } from "@/lib/whatsapp-notifications";
import { sendAdminOrderAlertEmail } from "@/lib/admin-alerts";
import { syncOrderToGoogleSheet } from "@/lib/google-sheets";
import { getUpiGatewayConfig, createUpiGatewayOrder } from "@/lib/upi-gateway";

export const runtime = "nodejs";
const ORDERS_FILE = path.join(process.cwd(), "data", "orders.json");

export async function POST(request: Request) {
  const ip = getClientIp(request);
  const rl = checkRateLimit(`order-create:${ip}`, "checkout");
  if (!rl.allowed) {
    return createRateLimitResponse(rl.limit, rl.resetSeconds, "Too many orders created. Please wait before creating another order.");
  }

  try {
    const session = getAuthenticatedCustomerFromRequest(request);
    const body = await request.json().catch(() => ({}));
    const { items, couponCode, shippingAddress, paymentMethod: rawPaymentMethod } = body;
    const paymentMethod: "UPI" | "COD" = rawPaymentMethod === "COD" ? "COD" : "UPI";

    // Security: NEVER trust frontend UID. Only use verified session UID.
    const authenticatedUid = session?.uid || undefined;

    if (!items || !Array.isArray(items) || items.length === 0) {
      return NextResponse.json({ error: "Shopping bag is empty." }, { status: 400 });
    }

    if (!shippingAddress || !shippingAddress.fullName || !shippingAddress.phone || !shippingAddress.pincode) {
      return NextResponse.json({ error: "Customer shipping details are incomplete." }, { status: 400 });
    }

    // 1. Server-side validation of cart items & price calculation against authoritative catalogue
    const authoritativeProducts = getAuthoritativeProducts();
    let subtotalPaise = 0;
    const validatedItems: any[] = [];
    const inventoryLines: Array<{ productId: string; quantity: number }> = [];

    for (const item of items) {
      const productId = item?.product?.id || item?.productId;
      const product = authoritativeProducts.find((p) => p.id === productId);
      if (!product) {
        return NextResponse.json(
          { error: `Product not found in official catalogue: ${item.product?.name || "Unknown item"}` },
          { status: 400 }
        );
      }
      const qty = Math.floor(Number(item.quantity));
      if (!Number.isFinite(qty) || qty < 1 || qty > 100) {
        return NextResponse.json(
          { error: `Invalid quantity for ${product.name}.` },
          { status: 400 }
        );
      }
      if (!product.inStock || product.stockCount < qty) {
        return NextResponse.json(
          { error: `Insufficient inventory for ${product.name}. Available: ${product.stockCount}` },
          { status: 400 }
        );
      }
      const itemPricePaise = Math.round(product.price * 100);
      subtotalPaise += itemPricePaise * qty;
      inventoryLines.push({ productId: product.id, quantity: qty });

      validatedItems.push({
        product: {
          ...product,
          // Guarantee authoritative price from server
          price: product.price,
        },
        quantity: qty,
        selectedVariant: item.selectedVariant || product.sizeVariant,
      });
    }

    // 2. Server-side coupon verification
    let discountPaise = 0;
    const subtotalRupees = Math.round(subtotalPaise / 100);

    if (couponCode) {
      const coupon = AVAILABLE_COUPONS.find((c) => c.code === String(couponCode).toUpperCase());
      if (coupon && subtotalRupees >= coupon.minOrderValue) {
        if (coupon.type === "percentage") {
          discountPaise = Math.round((subtotalPaise * coupon.value) / 100);
        } else {
          discountPaise = coupon.value * 100;
        }
      }
    }

    const discountRupees = Math.round(discountPaise / 100);

    // 3. Centralized shipping fee calculation
    const orderTotals = calculateOrderTotals(subtotalRupees, discountRupees);
    const shippingPaise = orderTotals.shippingFee * 100;
    const totalPaise = orderTotals.finalTotal * 100;

    // 4. Sanitize shipping address snapshot
    const accessKey = generateAccessKey();
    const now = new Date().toISOString();

    const addressSnapshot: ShippingAddress = {
      fullName: sanitizeText(shippingAddress.fullName, 100),
      email: sanitizeEmail(shippingAddress.email) || "",
      phone: sanitizePhone(shippingAddress.phone) || sanitizeText(shippingAddress.phone, 15),
      addressLine1: sanitizeText(shippingAddress.addressLine1, 200),
      addressLine2: sanitizeText(shippingAddress.addressLine2, 200),
      landmark: sanitizeText(shippingAddress.landmark, 150),
      city: sanitizeText(shippingAddress.city, 100),
      state: sanitizeText(shippingAddress.state, 100),
      pincode: (shippingAddress.pincode || "").replace(/\D/g, "").slice(0, 6),
    };

    // 5. Atomically validate & decrement stock and assign sequential Order ID
    const orderCreationResult = await withFileMutex(ORDERS_FILE, async () => {
      const stockRes = decrementProductInventory(inventoryLines);
      if (!stockRes.success) {
        return { error: stockRes.error || "Insufficient inventory", status: 400 as const };
      }

      const orderId = generateAuraOrderId();
      const orderStatus = paymentMethod === "COD" ? "CONFIRMED" : "PENDING_PAYMENT";

      const storedOrder: StoredOrder = {
        orderId,
        customerUid: authenticatedUid,
        customerDetails: addressSnapshot,
        deliveryAddressSnapshot: addressSnapshot,
        items: validatedItems,
        subtotalPaise,
        shippingPaise,
        discountPaise,
        totalPaise,
        currency: "INR",
        paymentMethod,
        paymentStatus: "PENDING_PAYMENT",
        orderStatus,
        source: "WEBSITE",
        createdAt: now,
        updatedAt: now,
        accessKey,
        auditTrail: [
          {
            id: `AUDIT-${crypto.randomBytes(4).toString("hex")}`,
            timestamp: now,
            action: "ORDER_CREATED",
            changedByRole: "CUSTOMER",
            author: addressSnapshot.fullName || authenticatedUid || "Customer",
            newStatus: `${orderStatus} / PENDING_PAYMENT`,
            notes: `Order placed via checkout (${paymentMethod})`,
          },
        ],
      };

      saveStoredOrder(storedOrder);
      return { storedOrder };
    });

    if ("error" in orderCreationResult) {
      return NextResponse.json({ error: orderCreationResult.error }, { status: orderCreationResult.status });
    }

    const storedOrder = orderCreationResult.storedOrder;
    const orderId = storedOrder.orderId;

    // 6. For UPI orders, attempt dynamic order creation via Self-Hosted UPI Gateway
    const gatewayConfig = getUpiGatewayConfig();
    let gatewayOrderId: string | undefined;
    let gatewayPaymentUrl: string | undefined;
    let gatewayUpiIntent: string | undefined;
    let gatewayExpiresAt: string | undefined;

    if (paymentMethod === "UPI" && gatewayConfig.enabled && gatewayConfig.isConfigured) {
      try {
        const appUrl = (process.env.NEXT_PUBLIC_APP_URL || "https://www.aurasparkles.com").trim().replace(/\/+$/, "");
        const redirectUrl = `${appUrl}/pay/${orderId}?key=${accessKey}`;
        const gwResult = await createUpiGatewayOrder({
          amountRupees: orderTotals.finalTotal,
          clientOrderId: orderId,
          customerName: addressSnapshot.fullName,
          customerEmail: addressSnapshot.email,
          customerMobile: addressSnapshot.phone,
          note: `Aura Sparkles ${orderId}`,
          redirectUrl,
        });

        if (gwResult.success) {
          gatewayOrderId = gwResult.gatewayOrderId;
          gatewayPaymentUrl = gwResult.paymentUrl;
          gatewayUpiIntent = gwResult.upiIntent;
          gatewayExpiresAt = gwResult.expiresAt;
          await withFileMutex(ORDERS_FILE, async () => {
            storedOrder.gatewayOrderId = gatewayOrderId;
            storedOrder.gatewayPaymentUrl = gatewayPaymentUrl;
            storedOrder.gatewayUpiIntent = gatewayUpiIntent;
            storedOrder.gatewayEnvironment = gatewayConfig.environment;
            storedOrder.gatewayExpiresAt = gatewayExpiresAt;
            saveStoredOrder(storedOrder);
          });
          console.log(`[Aura Orders] Created UPI Gateway order: ${gatewayOrderId} for ${orderId}`);
        } else {
          console.warn(`[Aura Orders] UPI Gateway notice: ${gwResult.error}. Operating with direct HDFC UPI mode.`);
        }
      } catch (gwErr: any) {
        console.warn(`[Aura Orders] UPI Gateway non-blocking error: ${gwErr.message}`);
      }
    }

    // Asynchronously trigger ORDER_PLACED WhatsApp notification
    dispatchOrderWhatsAppNotification("ORDER_PLACED", storedOrder).catch((err) => {
      console.warn("[Aura Orders] Background WhatsApp ORDER_PLACED notification failed:", err.message);
    });
    sendAdminOrderAlertEmail("NEW_ORDER", storedOrder).catch(() => {});
    syncOrderToGoogleSheet(storedOrder).catch(() => {});

    console.log(`[Aura Orders] New Order Created: ${orderId} (${paymentMethod}, Total: ₹${orderTotals.finalTotal}, Status: ${storedOrder.orderStatus})`);

    return NextResponse.json({
      success: true,
      orderId,
      accessKey,
      totalPaise,
      totalRupees: orderTotals.finalTotal,
      currency: "INR",
      paymentMethod,
      paymentStatus: storedOrder.paymentStatus,
      orderStatus: storedOrder.orderStatus,
      paymentUrl: paymentMethod === "UPI" ? `/pay/${orderId}?key=${accessKey}` : `/order-success/${orderId}?key=${accessKey}`,
      gatewayOrderId,
      gatewayPaymentUrl,
      gatewayUpiIntent,
    });
  } catch (error: any) {
    console.error("[Aura Orders] Error creating order:", error);
    return NextResponse.json({ error: error.message || "Failed to create order." }, { status: 500 });
  }
}
