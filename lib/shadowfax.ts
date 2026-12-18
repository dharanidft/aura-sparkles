import { StoredOrder } from "./upi-types";

const STAGING_BASE_URL = "https://dale.staging.shadowfax.in/api/v3";
const PROD_BASE_URL = "https://dale.shadowfax.in/api/v3";

export function getShadowfaxBaseUrl(): string {
  const custom = process.env.SHADOWFAX_BASE_URL?.trim();
  if (custom) return custom.replace(/\/+$/, "");
  return process.env.SHADOWFAX_ENV === "production" ? PROD_BASE_URL : STAGING_BASE_URL;
}

export function isShadowfaxConfigured(): boolean {
  return Boolean(process.env.SHADOWFAX_API_TOKEN?.trim());
}

export interface ShadowfaxCreateResult {
  success: boolean;
  awbNumber?: string;
  trackingUrl?: string;
  raw?: unknown;
  error?: string;
}

/**
 * Creates a forward delivery shipment in Shadowfax for an Aura order.
 */
export async function createShadowfaxShipment(order: StoredOrder): Promise<ShadowfaxCreateResult> {
  const token = process.env.SHADOWFAX_API_TOKEN?.trim();
  if (!token) {
    return { success: false, error: "SHADOWFAX_API_TOKEN is not configured" };
  }

  const baseUrl = getShadowfaxBaseUrl();
  const addr = order.customerDetails;
  const totalRupees = Math.round(order.totalPaise / 100);
  const isCod = order.paymentMethod === "COD" && order.paymentStatus !== "PAID";

  const payload = {
    order_details: {
      client_order_id: order.orderId,
      actual_weight: 500,
      product_value: totalRupees,
      payment_mode: isCod ? "COD" : "Prepaid",
      cod_amount: isCod ? totalRupees : 0,
      total_amount: totalRupees,
      order_type: "marketplace",
    },
    customer_details: {
      name: addr?.fullName || "Customer",
      contact: (addr?.phone || "").replace(/\D/g, "").slice(-10),
      address_line_1: addr?.addressLine1 || "Address",
      address_line_2: addr?.addressLine2 || "",
      city: addr?.city || "Chennai",
      state: addr?.state || "Tamil Nadu",
      pincode: Number(addr?.pincode) || 600040,
    },
    pickup_details: {
      name: process.env.SHADOWFAX_PICKUP_NAME || "Aura Sparkles Studio",
      contact: process.env.SHADOWFAX_PICKUP_PHONE || "9840022902",
      address_line_1: process.env.SHADOWFAX_PICKUP_ADDRESS || "Aura Sparkles Studio, Anna Nagar",
      city: process.env.SHADOWFAX_PICKUP_CITY || "Chennai",
      state: process.env.SHADOWFAX_PICKUP_STATE || "Tamil Nadu",
      pincode: Number(process.env.SHADOWFAX_PICKUP_PINCODE) || 600040,
    },
    product_details: (order.items || []).map((item) => ({
      sku_name: item.product?.name || "Aura Candle",
      sku_id: item.product?.id || "aura-item",
      price: item.product?.price || totalRupees,
      quantity: item.quantity || 1,
    })),
  };

  try {
    const res = await fetch(`${baseUrl}/clients/orders/`, {
      method: "POST",
      headers: {
        Authorization: `Token ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });

    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      return {
        success: false,
        raw: data,
        error: data?.message || data?.error || `Shadowfax API returned ${res.status}`,
      };
    }

    const awbNumber =
      data?.data?.awb_number ||
      data?.awb_number ||
      data?.data?.sfx_order_id ||
      order.orderId;

    return {
      success: true,
      awbNumber,
      trackingUrl: `https://tracker.shadowfax.in/?awb=${encodeURIComponent(awbNumber)}`,
      raw: data,
    };
  } catch (err: any) {
    return { success: false, error: err?.message || "Shadowfax request failed" };
  }
}
