import path from "path";
import crypto from "crypto";
import { ensureJsonFile, readJsonSafeSync, writeJsonAtomicSync, withFileMutex } from "./json-store";
import { getStoredOrderById } from "./order-store";
import { Review } from "./reviews";

const REVIEWS_FILE = path.join(process.cwd(), "data", "reviews.json");

export function getAllServerReviews(productId?: string): Review[] {
  ensureJsonFile(REVIEWS_FILE, []);
  const parsed = readJsonSafeSync<Review[]>(REVIEWS_FILE, []);
  const list = Array.isArray(parsed) ? parsed : [];
  if (productId) {
    const clean = productId.toLowerCase();
    return list.filter((r) => r.productId === productId || r.productId.toLowerCase() === clean);
  }
  return list;
}

export function getServerReviewStats(productId: string): { count: number; averageRating: number | null } {
  const list = getAllServerReviews(productId);
  if (list.length === 0) return { count: 0, averageRating: null };
  const sum = list.reduce((acc, r) => acc + Number(r.rating || 0), 0);
  return {
    count: list.length,
    averageRating: Number((sum / list.length).toFixed(1)),
  };
}

export function verifyQualifyingOrderServer(
  orderId: string,
  productId: string
): { isVerified: boolean; message: string } {
  const cleanOrderId = (orderId || "").trim();
  if (!cleanOrderId) {
    return {
      isVerified: false,
      message: "No Order ID provided. Review will be published without a Verified Purchase badge.",
    };
  }

  const order = getStoredOrderById(cleanOrderId);
  if (!order) {
    return {
      isVerified: false,
      message: `Order ID "${cleanOrderId}" could not be found in store order records.`,
    };
  }

  if (String(order.orderStatus || "").toUpperCase() === "CANCELLED") {
    return {
      isVerified: false,
      message: `Order "${cleanOrderId}" was cancelled and is ineligible for a Verified Purchase badge.`,
    };
  }

  const containsProduct = (order.items || []).some(
    (item: any) =>
      item.product?.id === productId ||
      item.product?.slug === productId ||
      item.id === productId
  );

  if (!containsProduct) {
    return {
      isVerified: false,
      message: `Order "${cleanOrderId}" was located, but does not include this product.`,
    };
  }

  return {
    isVerified: true,
    message: `Order "${cleanOrderId}" verified! Your review has earned the official "Verified Purchase" badge.`,
  };
}

export async function createServerReview(input: {
  productId: string;
  reviewerName: string;
  rating: number;
  title?: string;
  comment: string;
  orderId?: string;
  images?: string[];
}): Promise<{ review: Review; verificationMessage: string }> {
  return withFileMutex(REVIEWS_FILE, () => {
    ensureJsonFile(REVIEWS_FILE, []);
    const existing = getAllServerReviews();
    const verification = input.orderId
      ? verifyQualifyingOrderServer(input.orderId, input.productId)
      : { isVerified: false, message: "" };

    const review: Review = {
      id: `rev-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`,
      productId: input.productId.trim(),
      reviewerName: input.reviewerName.trim(),
      rating: Math.max(1, Math.min(5, Math.round(Number(input.rating) || 5))),
      title: input.title?.trim() || undefined,
      comment: input.comment.trim(),
      createdAt: new Date().toISOString(),
      isVerifiedPurchase: verification.isVerified,
      orderId: input.orderId ? input.orderId.trim().toUpperCase() : undefined,
      images: input.images && input.images.length > 0 ? input.images.filter(Boolean) : undefined,
    };

    const updated = [review, ...existing];
    writeJsonAtomicSync(REVIEWS_FILE, updated);
    return { review, verificationMessage: verification.message };
  });
}
