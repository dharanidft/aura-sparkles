import { NextResponse } from "next/server";
import path from "path";
import crypto from "crypto";
import { AVAILABLE_COUPONS } from "@/lib/products-data";
import { getAuthoritativeProducts, decrementProductInventory } from "@/lib/product-store";
import { calculateOrderTotals } from "@/lib/shipping";
import { generateAuraOrderId, generateAccessKey, saveStoredOrder } from "@/lib/order-store";
import { withFileMutex, hydrateJsonFromCloud } from "@/lib/json-store";
import { getAuthenticatedCustomerFromRequest } from "@/lib/session";
import { sanitizeText, sanitizeEmail, sanitizePhone } from "@/lib/sanitize";
import { StoredOrder } from "@/lib/upi-types";
import { ShippingAddress } from "@/lib/types";
import { dispatchOrderWhatsAppNotification } from "@/lib/whatsapp-notifications";
import { sendAdminOrderAlertEmail } from "@/lib/admin-alerts";
import { syncOrderToGoogleSheet } from "@/lib/google-sheets";

export const runtime = "nodejs";
const ORDERS_FILE = path.join(process.cwd(), "data", "orders.json");
const PRODUCTS_FILE = path.join(process.cwd(), "data", "products.json");

export async function POST(request: Request) {
  try {
    const session = getAuthenticatedCustomerFromRequest(request);
    const body = await request.json();
    const { items, couponCode, shippingAddress, paymentMethod = "COD" } = body;

    if (!items || !Array.isArray(items) || !items.length) {
      return NextResponse.json({ error: "Shopping cart is empty." }, { status: 400 });
    }

    if (!shippingAddress || !shippingAddress.fullName || !shippingAddress.phone || !shippingAddress.pincode) {
      return NextResponse.json({ error: "Shipping details are incomplete." }, { status: 400 });
    }

    // 1. Calculate and verify subtotal against authoritative product catalogue
    await hydrateJsonFromCloud(PRODUCTS_FILE);
    await hydrateJsonFromCloud(ORDERS_FILE);
    const authoritativeProducts = getAuthoritativeProducts();
    let subtotalPaise = 0;
    const validatedItems: any[] = [];
    const inventoryLines: Array<{ productId: string; quantity: number }> = [];

    for (const item of items) {
      const productId = item?.product?.id || item?.productId;
      const product = authoritativeProducts.find((p) => p.id === productId);
      if (!product) {
        return NextResponse.json({ error: `Product not found: ${item.product?.name || productId}` }, { status: 400 });
      }
      const qty = Math.floor(Number(item.quantity));
      if (!Number.isFinite(qty) || qty < 1 || qty > 100) {
        return NextResponse.json({ error: `Invalid quantity for ${product.name}` }, { status: 400 });
      }
      if (!product.inStock || product.stockCount < qty) {
        return NextResponse.json(
          { error: `Insufficient inventory for ${product.name}. Available: ${product.stockCount}` },
          { status: 400 }
        );
      }
      subtotalPaise += Math.round(product.price * 100) * qty;
      inventoryLines.push({ productId: product.id, quantity: qty });
      validatedItems.push({
        product: { ...product, price: product.price },
        quantity: qty,
        selectedVariant: item.selectedVariant || product.sizeVariant,
      });
    }

    const subtotal = Math.round(subtotalPaise / 100);

    // 2. Calculate discounts
    let discount = 0;
    if (couponCode) {
      const coupon = AVAILABLE_COUPONS.find((c) => c.code === String(couponCode).toUpperCase());
      if (coupon && subtotal >= coupon.minOrderValue) {
        if (coupon.type === "percentage") {
          discount = Math.round((subtotal * coupon.value) / 100);
        } else {
          discount = coupon.value;
        }
      }
    }

    // 3. Centralized shipping fee calculation (Free shipping on merchandise subtotal ₹499 and above after discount)
    const orderTotals = calculateOrderTotals(subtotal, discount);
    const finalTotal = orderTotals.finalTotal;
    const shippingPaise = orderTotals.shippingFee * 100;
    const discountPaise = discount * 100;
    const totalPaise = finalTotal * 100;

    // 4. Sanitize shipping address snapshot
    const now = new Date().toISOString();
    const accessKey = generateAccessKey();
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

    const normalizedMethod: StoredOrder["paymentMethod"] =
      paymentMethod === "CARD" ? "CARD" : paymentMethod === "UPI" ? "UPI" : "COD";

    // 5. Persist order atomically + decrement inventory
    const persisted = await withFileMutex(ORDERS_FILE, async () => {
      const stockRes = decrementProductInventory(inventoryLines);
      if (!stockRes.success) {
        return { error: stockRes.error || "Insufficient inventory", status: 400 as const };
      }

      const orderId = generateAuraOrderId();
      const storedOrder: StoredOrder = {
        orderId,
        customerUid: session?.uid || undefined,
        customerDetails: addressSnapshot,
        deliveryAddressSnapshot: addressSnapshot,
        items: validatedItems,
        subtotalPaise,
        shippingPaise,
        discountPaise,
        totalPaise,
        currency: "INR",
        paymentMethod: normalizedMethod,
        paymentStatus: "PENDING_PAYMENT",
        orderStatus: normalizedMethod === "COD" ? "CONFIRMED" : "PENDING_PAYMENT",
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
            author: addressSnapshot.fullName || session?.uid || "Customer",
            newStatus: `${normalizedMethod === "COD" ? "CONFIRMED" : "PENDING_PAYMENT"} / PENDING_PAYMENT`,
            notes: `Order placed via checkout (${normalizedMethod})`,
          },
        ],
      };

      saveStoredOrder(storedOrder);
      return { storedOrder };
    });

    if ("error" in persisted) {
      return NextResponse.json({ error: persisted.error }, { status: persisted.status });
    }

    const orderId = persisted.storedOrder.orderId;

    dispatchOrderWhatsAppNotification("ORDER_PLACED", persisted.storedOrder).catch((err) => {
      console.warn("[Checkout Orders] Background WhatsApp notification failed:", err.message);
    });
    sendAdminOrderAlertEmail("NEW_ORDER", persisted.storedOrder).catch(() => {});
    syncOrderToGoogleSheet(persisted.storedOrder).catch(() => {});

    // 6. Check Razorpay credentials if applicable
    const razorpayKey = process.env.RAZORPAY_KEY_ID || process.env.NEXT_PUBLIC_RAZORPAY_KEY_ID;
    const razorpaySecret = process.env.RAZORPAY_KEY_SECRET;

    if (razorpayKey && razorpaySecret && paymentMethod === "Razorpay") {
      try {
        const auth = Buffer.from(`${razorpayKey}:${razorpaySecret}`).toString("base64");
        const rzpResponse = await fetch("https://api.razorpay.com/v1/orders", {
          method: "POST",
          headers: {
            Authorization: `Basic ${auth}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            amount: finalTotal * 100,
            currency: "INR",
            receipt: orderId,
            notes: {
              customer_name: addressSnapshot.fullName,
              customer_phone: addressSnapshot.phone,
            },
          }),
        });

        const rzpData = await rzpResponse.json();
        return NextResponse.json({
          success: true,
          isLiveGateway: true,
          orderId,
          accessKey,
          razorpayOrderId: rzpData.id,
          amount: finalTotal,
          currency: "INR",
          razorpayKey,
        });
      } catch (err) {
        console.error("Razorpay API connection failed, falling back to test mode", err);
      }
    }

    return NextResponse.json({
      success: true,
      isLiveGateway: false,
      orderId,
      accessKey,
      amount: finalTotal,
      currency: "INR",
      paymentMethod: normalizedMethod,
      paymentStatus: persisted.storedOrder.paymentStatus,
      orderStatus: persisted.storedOrder.orderStatus,
    });
  } catch (error: any) {
    console.error("Error creating checkout order", error);
    return NextResponse.json({ error: error.message || "Failed to process order." }, { status: 500 });
  }
}
