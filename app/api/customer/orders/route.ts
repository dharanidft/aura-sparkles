import { NextResponse } from "next/server";
import { getAuthenticatedCustomerFromRequest } from "@/lib/session";
import { getAllStoredOrders } from "@/lib/order-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const session = getAuthenticatedCustomerFromRequest(request);
  if (!session) {
    return NextResponse.json({ error: "Unauthorized. Please log in." }, { status: 401 });
  }

  const allOrders = getAllStoredOrders();
  const cleanEmail = session.email ? session.email.trim().toLowerCase() : "";
  const cleanPhone = session.phoneNumber ? session.phoneNumber.replace(/\D/g, "").slice(-10) : "";

  // Match by customer UID, matching email, or matching phone number
  const customerOrders = allOrders.filter((order) => {
    const matchesUid = (order as any).customerUid === session.uid;
    const orderEmail = (order.customerDetails?.email || "").trim().toLowerCase();
    const orderPhone = (order.customerDetails?.phone || "").replace(/\D/g, "").slice(-10);
    const matchesEmail = cleanEmail && orderEmail && orderEmail === cleanEmail;
    const matchesPhone = cleanPhone && orderPhone && orderPhone === cleanPhone;
    return matchesUid || matchesEmail || matchesPhone;
  });

  // Sort newest first
  customerOrders.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());

  // Format normalized Gold-layer order contract for customer account UI
  const formatFulfilmentLabel = (status?: string) => {
    const upper = String(status || "").toUpperCase();
    switch (upper) {
      case "CONFIRMED":
        return "Confirmed";
      case "PROCESSING":
        return "Processing";
      case "PACKED":
        return "Packed";
      case "SHIPPED":
        return "Shipped";
      case "OUT_FOR_DELIVERY":
        return "Out for Delivery";
      case "DELIVERED":
      case "COMPLETED":
        return "Delivered";
      case "CANCELLED":
        return "Cancelled";
      case "PENDING_PAYMENT":
      case "PENDING":
        return "Order Placed";
      default:
        return status || "Order Placed";
    }
  };

  const normalizePaymentStatus = (status?: string): "confirmed" | "under_review" | "rejected" | "pending" => {
    const upper = String(status || "").toUpperCase();
    if (upper === "PAID" || upper === "CONFIRMED") return "confirmed";
    if (upper === "PAYMENT_REVIEW" || upper === "UNDER_REVIEW") return "under_review";
    if (upper === "PAYMENT_REJECTED" || upper === "REJECTED") return "rejected";
    return "pending";
  };

  const sanitizedOrders = customerOrders.map((ord) => {
    const addr: any = (ord as any).deliveryAddressSnapshot || ord.customerDetails || {};
    const normalizedAddress = {
      ...addr,
      recipientName: addr.recipientName || addr.fullName || "",
      fullName: addr.fullName || addr.recipientName || "",
      deliveryPhone: addr.deliveryPhone || addr.phone || "",
      phone: addr.phone || addr.deliveryPhone || "",
      postalCode: addr.postalCode || addr.pincode || "",
      pincode: addr.pincode || addr.postalCode || "",
    };

    const normalizedItems = (ord.items || []).map((item: any) => {
      const prod = item.product || {};
      const unitPrice = prod.price ?? item.price ?? 0;
      return {
        ...item,
        product: prod,
        id: prod.id || item.id,
        name: prod.name || item.name || "Handcrafted Candle",
        image: (Array.isArray(prod.images) && prod.images[0]) || item.image || "",
        price: unitPrice,
        pricePaise: Math.round(unitPrice * 100),
        selectedWeight: item.selectedVariant || item.selectedWeight || prod.sizeVariant || prod.netWeight || "",
        selectedFragrance: prod.fragranceFamily || item.selectedFragrance || "",
      };
    });

    const totalRupees = ord.totalPaise / 100;

    return {
      orderId: ord.orderId,
      createdAt: ord.createdAt,
      updatedAt: ord.updatedAt,
      items: normalizedItems,
      subtotalPaise: ord.subtotalPaise,
      shippingPaise: ord.shippingPaise,
      discountPaise: ord.discountPaise,
      totalPaise: ord.totalPaise,
      totalRupees,
      totalAmount: totalRupees,
      currency: ord.currency,
      paymentMethod: ord.paymentMethod,
      paymentStatus: normalizePaymentStatus(ord.paymentStatus),
      rawPaymentStatus: ord.paymentStatus,
      orderStatus: ord.orderStatus,
      fulfilmentStatus: formatFulfilmentLabel(ord.orderStatus),
      shippingAddress: normalizedAddress,
      deliveryAddressSnapshot: normalizedAddress,
      shipment: ord.shipment,
      accessKey: ord.accessKey,
      hasProof: !!ord.proof,
      proofSubmittedAt: ord.proof?.submittedAt,
      customerUtr: ord.proof?.transactionReference,
      transactionReference: ord.proof?.transactionReference,
      verificationStatus: ord.proof?.verificationStatus,
      verificationNote: ord.proof?.verificationNote,
    };
  });

  return NextResponse.json({
    success: true,
    orders: sanitizedOrders,
  });
}
