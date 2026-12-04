import { NextResponse } from "next/server";
import { getAuthoritativeProducts } from "@/lib/product-store";
import { getStoredOrderById } from "@/lib/order-store";
import { getAuthenticatedCustomerFromRequest } from "@/lib/session";
import { processChatbotAction, processChatbotUserInput, BotMessage, BotProductRecommendation } from "@/lib/aura-bot/skills";
import { Product } from "@/lib/types";
import { checkRateLimit, getClientIp, createRateLimitResponse } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function toRecommendation(p: Product): BotProductRecommendation {
  return {
    id: p.id,
    name: p.name,
    slug: p.slug,
    price: p.price,
    originalPrice: p.mrp > p.price ? p.mrp : undefined,
    category: p.category,
    image: (Array.isArray(p.images) && p.images[0]) || "/images/logo.png",
    size: p.sizeVariant || p.netWeight,
    highlight: p.tagline || `${p.fragranceFamily} · ${p.burnTime || "Hand-poured soy wax"}`,
    product: p,
  };
}

function rankLiveProducts(query: string, products: Product[], maxPrice?: number): Product[] {
  const q = query.toLowerCase();
  const tokens = q
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length >= 3 && !["for", "and", "the", "with", "candle", "candles", "under", "below", "best", "show", "looking", "need", "want"].includes(t));

  const scored = products
    .filter((p) => p.inStock && p.stockCount > 0 && (maxPrice === undefined || p.price <= maxPrice))
    .map((p) => {
      let score = 0;
      const notes = [
        ...(p.notes?.top || []),
        ...(p.notes?.heart || []),
        ...(p.notes?.base || []),
      ].join(" ").toLowerCase();
      const haystack = `${p.name} ${p.tagline || ""} ${p.description || ""} ${p.category} ${p.fragranceFamily} ${p.collection || ""} ${notes}`.toLowerCase();

      for (const tok of tokens) {
        if (p.name.toLowerCase().includes(tok)) score += 6;
        if (notes.includes(tok)) score += 5;
        if ((p.fragranceFamily || "").toLowerCase().includes(tok)) score += 4;
        if ((p.category || "").toLowerCase().includes(tok)) score += 3;
        if (haystack.includes(tok)) score += 2;
      }

      if (p.isBestseller) score += 1.5;
      if (p.rating) score += p.rating * 0.2;
      return { product: p, score };
    })
    .filter((item) => tokens.length === 0 || item.score > 2)
    .sort((a, b) => b.score - a.score || a.product.price - b.product.price);

  return scored.slice(0, 3).map((s) => s.product);
}

export async function POST(request: Request) {
  const ip = getClientIp(request);
  const rl = checkRateLimit(`chat:${ip}`, { maxRequests: 40, windowMs: 60 * 1000 });
  if (!rl.allowed) {
    return createRateLimitResponse(rl.limit, rl.resetSeconds);
  }

  try {
    const body = await request.json().catch(() => ({}));
    const { message, action, payload } = body;
    const ts = new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

    const allProducts = getAuthoritativeProducts();
    const inStockProducts = allProducts.filter((p) => p.inStock && p.stockCount > 0);

    // 1. Live Order ID lookup inside chat
    const rawText = typeof message === "string" ? message.trim() : "";
    const orderMatch = rawText.match(/\b(AURA-\d{4}-\d{4,8})\b/i);
    if (orderMatch) {
      const orderId = orderMatch[1].toUpperCase();
      const order = getStoredOrderById(orderId);
      if (order) {
        const session = getAuthenticatedCustomerFromRequest(request);
        const isOwner = Boolean(session && order.customerUid === session.uid);
        const reply: BotMessage = {
          id: `bot-order-${Date.now()}`,
          sender: "bot",
          text:
            `📦 **Order ${order.orderId}**\n` +
            `• Order Status: **${order.orderStatus}**\n` +
            `• Payment (${order.paymentMethod}): **${order.paymentStatus}**` +
            (order.shipment?.awbNumber ? `\n• Courier AWB: **${order.shipment.awbNumber}** (${order.shipment.courierName})` : "") +
            (!isOwner ? `\n\nFor full invoice & address details, verify via our Track Order page or your Account.` : ""),
          quickActions: [
            { label: "🔍 Open Live Order Tracker", action: "nav_track_order" },
            { label: "💬 Talk on WhatsApp", action: "skill_whatsapp_handoff" },
          ],
          timestamp: ts,
        };
        return NextResponse.json({ success: true, reply, source: "live_order_store" });
      }
      const notFoundReply: BotMessage = {
        id: `bot-order-nf-${Date.now()}`,
        sender: "bot",
        text: `I couldn't find order **${orderId}** in our system. Please double-check your Order ID or reach out on WhatsApp (+91 98400 22902) for instant studio assistance.`,
        quickActions: [
          { label: "🔍 Open Order Tracker", action: "nav_track_order" },
          { label: "💬 WhatsApp Support", action: "skill_whatsapp_handoff" },
        ],
        timestamp: ts,
      };
      return NextResponse.json({ success: true, reply: notFoundReply, source: "live_order_store" });
    }

    // 2. Skill action enriched with live in-stock catalogue items
    if (action && typeof action === "string") {
      const baseReply = processChatbotAction(action, payload);
      if (baseReply.products && baseReply.products.length > 0) {
        // Hydrate slugs from live authoritative catalogue so prices/images/inStock reflect current products.json
        baseReply.products = baseReply.products
          .map((rec) => {
            const live = inStockProducts.find((p) => p.slug === rec.slug) || allProducts.find((p) => p.slug === rec.slug);
            return live && live.inStock && live.stockCount > 0 ? toRecommendation(live) : rec;
          })
          .slice(0, 3);
      }
      return NextResponse.json({ success: true, reply: baseReply, source: "live_skills" });
    }

    // 3. Free-text query matched against live 75-product catalog
    if (rawText) {
      const lower = rawText.toLowerCase();
      const budgetMatch = lower.match(/(?:under|below|less than|within|max)\s*(?:rs\.?|inr|₹)?\s*(\d{2,5})/i);
      const maxPrice = budgetMatch ? parseInt(budgetMatch[1], 10) : undefined;

      // Check deterministic intent first for studio/policy/order questions
      const deterministic = processChatbotUserInput(rawText);
      const liveMatches = rankLiveProducts(rawText, inStockProducts, maxPrice);

      if (liveMatches.length > 0) {
        const liveRecommendations = liveMatches.map(toRecommendation);
        const reply: BotMessage = {
          id: `bot-live-${Date.now()}`,
          sender: "bot",
          text: maxPrice
            ? `Here are our top hand-poured fragrance picks currently in stock under ₹${maxPrice}:`
            : `Based on our live studio catalogue (${inStockProducts.length} handcrafted items in stock), here are the best matches for "${rawText}":`,
          products: liveRecommendations,
          quickActions: deterministic.quickActions || [
            { label: "🕯️ Scent Matcher", action: "skill_scent_start" },
            { label: "🎁 Gift Finder", action: "skill_gift_start" },
          ],
          timestamp: ts,
        };
        return NextResponse.json({ success: true, reply, source: "live_catalog" });
      }

      // Enrich deterministic recommendations with live store products
      if (deterministic.products && deterministic.products.length > 0) {
        deterministic.products = deterministic.products.map((rec) => {
          const live = inStockProducts.find((p) => p.slug === rec.slug);
          return live ? toRecommendation(live) : rec;
        });
      }
      return NextResponse.json({ success: true, reply: deterministic, source: "intent_fallback" });
    }

    return NextResponse.json({ error: "Please send a message or action." }, { status: 400 });
  } catch (err: any) {
    console.error("[Aura Chat API] Error:", err);
    return NextResponse.json({ error: "Failed to process chat request." }, { status: 500 });
  }
}
