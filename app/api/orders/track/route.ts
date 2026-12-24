import { NextResponse } from "next/server";
import path from "path";
import { getAllStoredOrders, getStoredOrderById } from "@/lib/order-store";
import { hydrateJsonFromCloud } from "@/lib/json-store";
import { getAuthenticatedCustomerFromRequest } from "@/lib/session";
import { checkRateLimit, getClientIp, createRateLimitResponse } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const ORDERS_FILE = path.join(process.cwd(), "data", "orders.json");

function maskName(name: string): string {
  if (!name) return "Customer";
  return name
    .split(/\s+/)
    .map((part) => (part.length <= 1 ? part : `${part[0]}${"*".repeat(Math.min(4, part.length - 1))}`))
    .join(" ");
}

function maskPhone(phone: string): string {
  const digits = (phone || "").replace(/\D/g, "");
  if (digits.length < 4) return "******";
  return `${"*".repeat(Math.max(0, digits.length - 4))}${digits.slice(-4)}`;
}

export async function GET(request: Request) {
  const ip = getClientIp(request);
  const rl = checkRateLimit(`order-track:${ip}`, { maxRequests: 25, windowMs: 60 * 1000 });
  if (!rl.allowed) {
    return createRateLimitResponse(rl.limit, rl.resetSeconds);
  }

  const { searchParams } = new URL(request.url);
  const q = (searchParams.get("q") || "").trim();
  if (!q) {
    return NextResponse.json({ error: "Please provide an Order ID or registered phone number." }, { status: 400 });
  }

  await hydrateJsonFromCloud(ORDERS_FILE);
  const session = getAuthenticatedCustomerFromRequest(request);
  let order = getStoredOrderById(q);

  if (!order) {
    const cleanPhone = q.replace(/\D/g, "").slice(-10);
    if (cleanPhone.length === 10) {
      // Phone lookup returns full records if authenticated for that phone, or latest masked status summary
      const all = getAllStoredOrders();
      const matching = all
        .filter((o) => (o.customerDetails?.phone || "").replace(/\D/g, "").slice(-10) === cleanPhone)
        .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

      if (matching.length > 0) {
        const sessionPhone = session?.phoneNumber ? session.phoneNumber.replace(/\D/g, "").slice(-10) : "";
        const isOwner = Boolean(session && (matching[0].customerUid === session.uid || (sessionPhone && sessionPhone === cleanPhone)));
        if (isOwner) {
          order = matching[0];
        } else {
          // For unauthenticated phone lookup, return safe masked summary + sign-in hint instead of leaking street addresses
          const ord = matching[0];
          return NextResponse.json({
            success: true,
            isMasked: true,
            order: {
              id: ord.orderId,
              createdAt: ord.createdAt,
              items: (ord.items || []).map((i: any) => ({
                product: {
                  id: i.product?.id || i.id,
                  name: i.product?.name || i.name,
                  price: i.product?.price ?? i.price ?? 0,
                  images: i.product?.images || [],
                },
                quantity: i.quantity,
              })),
              subtotal: Math.round((ord.subtotalPaise || 0) / 100),
              discount: Math.round((ord.discountPaise || 0) / 100),
              shippingFee: Math.round((ord.shippingPaise || 0) / 100),
              total: Math.round((ord.totalPaise || 0) / 100),
              shippingAddress: {
                fullName: maskName(ord.customerDetails?.fullName || ""),
                email: "",
                phone: maskPhone(ord.customerDetails?.phone || ""),
                addressLine1: "Sign in to view full street address",
                city: ord.customerDetails?.city || "",
                state: ord.customerDetails?.state || "",
                pincode: ord.customerDetails?.pincode || "",
              },
              paymentMethod: ord.paymentMethod,
              paymentStatus: ord.paymentStatus === "PAID" || ord.paymentStatus === "CONFIRMED" ? "Paid" : ord.paymentMethod === "COD" ? "COD" : "Pending",
              orderStatus: ord.orderStatus,
              trackingNumber: ord.shipment?.awbNumber,
              courierName: ord.shipment?.courierName,
              trackingUrl: ord.shipment?.trackingUrl,
              estimatedDeliveryDate: ord.shipment?.estimatedDeliveryDate,
            },
          });
        }
      }
    }
  }

  if (!order) {
    return NextResponse.json({ success: false, error: "Order not found." }, { status: 404 });
  }

  const sessionPhone = session?.phoneNumber ? session.phoneNumber.replace(/\D/g, "").slice(-10) : "";
  const sessionEmail = session?.email ? session.email.trim().toLowerCase() : "";
  const orderPhone = (order.customerDetails?.phone || "").replace(/\D/g, "").slice(-10);
  const orderEmail = (order.customerDetails?.email || "").trim().toLowerCase();
  const isOwner = Boolean(
    session &&
      (order.customerUid === session.uid ||
        (sessionEmail && orderEmail && sessionEmail === orderEmail) ||
        (sessionPhone && orderPhone && sessionPhone === orderPhone))
  );

  return NextResponse.json({
    success: true,
    isMasked: !isOwner,
    order: {
      id: order.orderId,
      createdAt: order.createdAt,
      items: (order.items || []).map((i: any) => ({
        product: {
          id: i.product?.id || i.id,
          name: i.product?.name || i.name,
          price: i.product?.price ?? i.price ?? 0,
          images: i.product?.images || [],
        },
        quantity: i.quantity,
      })),
      subtotal: Math.round((order.subtotalPaise || 0) / 100),
      discount: Math.round((order.discountPaise || 0) / 100),
      shippingFee: Math.round((order.shippingPaise || 0) / 100),
      total: Math.round((order.totalPaise || 0) / 100),
      shippingAddress: isOwner
        ? order.deliveryAddressSnapshot || order.customerDetails
        : {
            fullName: maskName(order.customerDetails?.fullName || ""),
            email: "",
            phone: maskPhone(order.customerDetails?.phone || ""),
            addressLine1: "Sign in to view full street address",
            city: order.customerDetails?.city || "",
            state: order.customerDetails?.state || "",
            pincode: order.customerDetails?.pincode || "",
          },
      paymentMethod: order.paymentMethod,
      paymentStatus:
        order.paymentStatus === "PAID" || order.paymentStatus === "CONFIRMED"
          ? "Paid"
          : order.paymentMethod === "COD"
          ? "COD"
          : "Pending",
      orderStatus: order.orderStatus,
      trackingNumber: order.shipment?.awbNumber,
      courierName: order.shipment?.courierName,
      trackingUrl: order.shipment?.trackingUrl,
      estimatedDeliveryDate: order.shipment?.estimatedDeliveryDate,
      accessKey: isOwner ? order.accessKey : undefined,
    },
  });
}
