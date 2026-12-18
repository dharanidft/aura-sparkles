import { NextResponse } from "next/server";
import path from "path";
import { getStoredOrderById, saveStoredOrder } from "@/lib/order-store";
import { hydrateJsonFromCloud, withFileMutex } from "@/lib/json-store";
import { OrderLifecycleStatus } from "@/lib/upi-types";
import { dispatchOrderWhatsAppNotification } from "@/lib/whatsapp-notifications";
import { syncOrderToGoogleSheet } from "@/lib/google-sheets";

export const runtime = "nodejs";
const ORDERS_FILE = path.join(process.cwd(), "data", "orders.json");

function mapShadowfaxStatus(sfxStatus: string): OrderLifecycleStatus | null {
  const s = sfxStatus.toLowerCase();
  if (s.includes("delivered") && !s.includes("out")) return "DELIVERED";
  if (s.includes("out_for_delivery") || s.includes("out for delivery") || s.includes("ofd")) {
    return "OUT_FOR_DELIVERY";
  }
  if (s.includes("picked") || s.includes("in_transit") || s.includes("dispatched")) {
    return "SHIPPED";
  }
  if (s.includes("cancel")) return "CANCELLED";
  return null;
}

export async function POST(request: Request) {
  try {
    const secret = process.env.SHADOWFAX_WEBHOOK_SECRET?.trim();
    if (secret) {
      const provided = request.headers.get("x-shadowfax-secret") || request.headers.get("authorization");
      if (provided !== secret && provided !== `Bearer ${secret}`) {
        return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
      }
    }

    const body = await request.json().catch(() => ({}));
    const orderId = body?.client_order_id || body?.order_id || body?.data?.client_order_id;
    const rawStatus = body?.status || body?.current_status || body?.data?.status || "";
    const awbNumber = body?.awb_number || body?.data?.awb_number;

    if (!orderId || !rawStatus) {
      return NextResponse.json({ error: "Missing orderId or status" }, { status: 400 });
    }

    await hydrateJsonFromCloud(ORDERS_FILE);
    const mappedStatus = mapShadowfaxStatus(String(rawStatus));

    const updatedOrder = await withFileMutex(ORDERS_FILE, () => {
      const order = getStoredOrderById(String(orderId));
      if (!order) return null;

      if (mappedStatus) {
        order.orderStatus = mappedStatus;
      }
      order.shipment = {
        ...order.shipment,
        courierName: "Shadowfax",
        awbNumber: awbNumber || order.shipment?.awbNumber,
        trackingUrl:
          order.shipment?.trackingUrl ||
          (awbNumber ? `https://tracker.shadowfax.in/?awb=${encodeURIComponent(awbNumber)}` : ""),
      };
      order.updatedAt = new Date().toISOString();
      saveStoredOrder(order);
      return order;
    });

    if (!updatedOrder) {
      return NextResponse.json({ error: "Order not found" }, { status: 404 });
    }

    syncOrderToGoogleSheet(updatedOrder).catch(() => {});

    if (mappedStatus === "SHIPPED") {
      dispatchOrderWhatsAppNotification("COURIER_DISPATCHED", updatedOrder, {
        courier: "Shadowfax",
        awb: updatedOrder.shipment?.awbNumber,
        trackingUrl: updatedOrder.shipment?.trackingUrl,
      }).catch(() => {});
    } else if (mappedStatus === "OUT_FOR_DELIVERY") {
      dispatchOrderWhatsAppNotification("OUT_FOR_DELIVERY", updatedOrder).catch(() => {});
    } else if (mappedStatus === "DELIVERED") {
      dispatchOrderWhatsAppNotification("DELIVERED", updatedOrder).catch(() => {});
    }

    return NextResponse.json({ success: true, orderId: updatedOrder.orderId, status: updatedOrder.orderStatus });
  } catch (err: any) {
    return NextResponse.json({ error: err?.message || "Webhook error" }, { status: 500 });
  }
}
