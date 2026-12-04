import { NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import net from "net";
import { verifyAdminRequest } from "@/lib/security";

export const runtime = "nodejs";

const UPLOADS_DIR = path.join(process.cwd(), "public", "uploads", "products");
const MAX_DOWNLOAD_BYTES = 10 * 1024 * 1024; // 10 MB

function isPrivateOrBlockedHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (!lower) return true;
  if (lower === "localhost" || lower.endsWith(".localhost") || lower.endsWith(".local") || lower.endsWith(".internal")) {
    return true;
  }

  const ipType = net.isIP(lower);
  if (ipType === 4) {
    const parts = lower.split(".").map((n) => parseInt(n, 10));
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // Cloud metadata / link-local
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  } else if (ipType === 6) {
    if (lower === "::1" || lower === "::" || lower.startsWith("fe80:") || lower.startsWith("fc") || lower.startsWith("fd")) {
      return true;
    }
  }
  return false;
}

function normalizeExternalImageUrl(rawUrl: string): string {
  const url = rawUrl.trim();

  // Convert Google Drive sharing links to direct download links
  const gdriveMatch = url.match(/drive\.google\.com\/(?:file\/d\/|open\?id=)([a-zA-Z0-9_-]+)/);
  if (gdriveMatch && gdriveMatch[1]) {
    return `https://drive.google.com/uc?export=download&id=${gdriveMatch[1]}`;
  }

  // Convert Dropbox links
  if (url.includes("dropbox.com") && url.includes("dl=0")) {
    return url.replace("dl=0", "raw=1");
  }

  return url;
}

export async function POST(request: Request) {
  const auth = verifyAdminRequest(request);
  if (!auth.authorized) {
    return NextResponse.json({ error: "Unauthorized. Valid admin credentials required." }, { status: 401 });
  }

  let requestedUrl = "";

  try {
    if (!fs.existsSync(UPLOADS_DIR)) {
      fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    }

    const body = await request.json().catch(() => ({}));
    const { url } = body;

    if (!url || typeof url !== "string") {
      return NextResponse.json({ error: "Missing or invalid 'url' in request body." }, { status: 400 });
    }

    requestedUrl = url.trim();
    const targetUrl = normalizeExternalImageUrl(requestedUrl);

    // If it's already a local relative path, return immediately
    if (targetUrl.startsWith("/")) {
      return NextResponse.json({ success: true, url: targetUrl, isLocal: true });
    }

    // Validate URL protocol and block SSRF targets
    let parsed: URL;
    try {
      parsed = new URL(targetUrl);
    } catch {
      return NextResponse.json({ error: "Malformed image URL." }, { status: 400 });
    }

    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return NextResponse.json({ error: "Only HTTP and HTTPS image URLs are allowed." }, { status: 400 });
    }

    if (isPrivateOrBlockedHostname(parsed.hostname)) {
      return NextResponse.json({ error: "Blocked unsafe or private network URL." }, { status: 400 });
    }

    // Fetch the remote image with timeout & browser headers
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const response = await fetch(parsed.toString(), {
      headers: {
        "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
        "Accept": "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
      },
      signal: controller.signal,
    });
    clearTimeout(timer);

    if (!response.ok) {
      console.warn(`[Image Import] Remote URL returned status ${response.status}: ${targetUrl}`);
      return NextResponse.json({
        success: false,
        fallbackUrl: targetUrl,
        message: `Remote server returned HTTP ${response.status}. Using direct web link instead.`,
      });
    }

    const contentType = (response.headers.get("content-type") || "").toLowerCase();
    const arrayBuf = await response.arrayBuffer();
    const buffer = Buffer.from(arrayBuf);

    if (buffer.length > MAX_DOWNLOAD_BYTES) {
      return NextResponse.json({
        success: false,
        fallbackUrl: targetUrl,
        message: "Remote image exceeds 10 MB limit. Using direct web link instead.",
      });
    }

    if (buffer.length < 50) {
      return NextResponse.json({
        success: false,
        fallbackUrl: targetUrl,
        message: "File returned is too small or empty. Using direct web link instead.",
      });
    }

    // Determine extension
    let ext = ".jpg";
    if (contentType.includes("png") || buffer.slice(0, 8).includes(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) {
      ext = ".png";
    } else if (contentType.includes("webp") || buffer.slice(8, 12).toString() === "WEBP") {
      ext = ".webp";
    } else if (contentType.includes("gif")) {
      ext = ".gif";
    } else if (contentType.includes("avif")) {
      ext = ".avif";
    }

    const uniqueSuffix = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
    const filename = `imported-${uniqueSuffix}${ext}`;
    const filePath = path.join(UPLOADS_DIR, filename);

    fs.writeFileSync(filePath, buffer);

    const localUrl = `/uploads/products/${filename}`;

    return NextResponse.json({
      success: true,
      url: localUrl,
      originalUrl: targetUrl,
      size: buffer.length,
    });
  } catch (err: any) {
    console.error("Failed to import image from URL:", err);
    return NextResponse.json({
      success: false,
      fallbackUrl: requestedUrl,
      message: err?.message || "Failed to download image",
    });
  }
}
