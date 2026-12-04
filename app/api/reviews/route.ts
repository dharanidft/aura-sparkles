import { NextResponse } from "next/server";
import {
  getAllServerReviews,
  getServerReviewStats,
  createServerReview,
  verifyQualifyingOrderServer,
} from "@/lib/review-store";
import { sanitizeText } from "@/lib/sanitize";
import { checkRateLimit, getClientIp, createRateLimitResponse } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const productId = searchParams.get("productId") || undefined;
  const verifyOrderId = searchParams.get("verifyOrderId");

  if (verifyOrderId && productId) {
    const check = verifyQualifyingOrderServer(verifyOrderId, productId);
    return NextResponse.json({ success: true, ...check });
  }

  const reviews = getAllServerReviews(productId);
  const stats = productId
    ? getServerReviewStats(productId)
    : {
        count: reviews.length,
        averageRating:
          reviews.length > 0
            ? Number((reviews.reduce((a, r) => a + r.rating, 0) / reviews.length).toFixed(1))
            : null,
      };

  return NextResponse.json({
    success: true,
    reviews,
    stats,
  });
}

export async function POST(request: Request) {
  const ip = getClientIp(request);
  const rl = checkRateLimit(`review-post:${ip}`, { maxRequests: 8, windowMs: 10 * 60 * 1000 });
  if (!rl.allowed) {
    return createRateLimitResponse(rl.limit, rl.resetSeconds, "Please wait before submitting another review.");
  }

  try {
    const body = await request.json().catch(() => ({}));
    const productId = sanitizeText(body.productId, 100);
    const reviewerName = sanitizeText(body.reviewerName, 80);
    const comment = sanitizeText(body.comment, 2000);
    const title = sanitizeText(body.title, 120);
    const orderId = sanitizeText(body.orderId, 50);
    const rating = Number(body.rating);

    if (!productId) {
      return NextResponse.json({ error: "Product ID is required." }, { status: 400 });
    }
    if (!reviewerName || reviewerName.length < 2) {
      return NextResponse.json({ error: "Please enter your name (at least 2 characters)." }, { status: 400 });
    }
    if (!comment || comment.length < 5) {
      return NextResponse.json({ error: "Please write at least a brief comment about your experience." }, { status: 400 });
    }
    if (!Number.isFinite(rating) || rating < 1 || rating > 5) {
      return NextResponse.json({ error: "Rating must be between 1 and 5." }, { status: 400 });
    }

    const rawImages = Array.isArray(body.images) ? body.images : [];
    const safeImages = rawImages
      .filter((u: unknown): u is string => typeof u === "string" && /^https?:\/\//i.test(u.trim()))
      .slice(0, 3);

    const { review } = await createServerReview({
      productId,
      reviewerName,
      rating,
      title: title || undefined,
      comment,
      orderId: orderId || undefined,
      images: safeImages,
    });

    const stats = getServerReviewStats(productId);
    const reviews = getAllServerReviews(productId);

    return NextResponse.json({
      success: true,
      review,
      reviews,
      stats,
      message: review.isVerifiedPurchase
        ? "Review published with Verified Purchase status!"
        : "Thank you for your review! It has been published to the product page.",
    });
  } catch (err: any) {
    console.error("[Aura Reviews API] Error saving review:", err);
    return NextResponse.json({ error: "Failed to publish review." }, { status: 500 });
  }
}
