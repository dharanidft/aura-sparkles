import { NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import crypto from "crypto";
import { verifyAdminRequest } from "@/lib/security";
import { uploadToFirebaseStorage, saveMediaToFirestore } from "@/lib/firebase-cloud";

export const runtime = "nodejs";

const UPLOADS_DIR = path.join(process.cwd(), "public", "uploads", "products");

export async function POST(request: Request) {
  const auth = verifyAdminRequest(request);
  if (!auth.authorized) {
    return NextResponse.json({ error: "Unauthorized. Valid admin credentials required." }, { status: 401 });
  }

  try {
    if (!fs.existsSync(UPLOADS_DIR)) {
      fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    }

    const contentType = request.headers.get("content-type") || "";

    // ─── Scenario A: Base64 / JSON Data URL Upload ───────────────────────────
    if (contentType.includes("application/json")) {
      const body = await request.json();
      const { dataUrl, filename: origName } = body;

      if (!dataUrl || typeof dataUrl !== "string") {
        return NextResponse.json({ error: "Missing 'dataUrl' in JSON payload." }, { status: 400 });
      }

      // Match mime and base64 data
      const match = dataUrl.match(/^data:image\/([a-zA-Z0-9+.-]+);base64,(.+)$/);
      if (!match) {
        return NextResponse.json({ error: "Invalid dataUrl format. Must be data:image/...;base64,..." }, { status: 400 });
      }

      let subType = match[1].toLowerCase();
      if (subType === "jpeg") subType = "jpg";
      const base64Data = match[2];
      const buffer = Buffer.from(base64Data, "base64");

      const MAX_SIZE = 15 * 1024 * 1024;
      if (buffer.length > MAX_SIZE) {
        return NextResponse.json({ error: "Image file exceeds maximum limit of 15MB." }, { status: 400 });
      }

      const safeBaseName = (origName ? path.basename(origName, path.extname(origName)) : "upload")
        .toLowerCase()
        .replace(/[^a-z0-9_-]/g, "_")
        .slice(0, 40);
      const uniqueSuffix = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
      const filename = `${safeBaseName || "product"}-${uniqueSuffix}.${subType}`;
      const filePath = path.join(UPLOADS_DIR, filename);

      fs.writeFileSync(filePath, buffer);
      const mimeType = subType === "jpg" ? "image/jpeg" : `image/${subType}`;
      const cloudUrl = await uploadToFirebaseStorage(`products/${filename}`, buffer, mimeType);
      const savedInFirestore = !cloudUrl && (await saveMediaToFirestore(filename, buffer, mimeType));
      const publicUrl = cloudUrl || (savedInFirestore ? `/api/media/${filename}` : `/uploads/products/${filename}`);
      return NextResponse.json({
        success: true,
        url: publicUrl,
        filename,
        size: buffer.length,
      });
    }

    // ─── Scenario B: Multipart FormData File Upload ─────────────────────────
    const formData = await request.formData();
    const file = formData.get("file") as File | null;

    if (!file) {
      return NextResponse.json({ error: "No file provided in 'file' field." }, { status: 400 });
    }

    // Validate mime type
    const mime = file.type.toLowerCase();
    const allowedMimes = ["image/jpeg", "image/png", "image/webp", "image/gif", "image/avif"];
    if (!allowedMimes.includes(mime)) {
      return NextResponse.json(
        { error: `Unsupported image format (${mime}). Allowed formats: JPG, PNG, WebP, GIF, AVIF.` },
        { status: 400 }
      );
    }

    // Enforce 15MB limit
    const MAX_SIZE = 15 * 1024 * 1024;
    if (file.size > MAX_SIZE) {
      return NextResponse.json(
        { error: "Image file exceeds maximum limit of 15MB." },
        { status: 400 }
      );
    }

    const bytes = await file.arrayBuffer();
    const buffer = Buffer.from(bytes);

    // Compute extension safely
    const ext = (path.extname(file.name).toLowerCase() || (mime === "image/png" ? ".png" : mime === "image/webp" ? ".webp" : ".jpg")).toLowerCase();
    const safeBaseName = path.basename(file.name, ext).toLowerCase().replace(/[^a-z0-9_-]/g, "_").slice(0, 40);
    const uniqueSuffix = `${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
    const filename = `${safeBaseName || "product"}-${uniqueSuffix}${ext}`;
    const filePath = path.join(UPLOADS_DIR, filename);

    fs.writeFileSync(filePath, buffer);

    const cloudUrl = await uploadToFirebaseStorage(`products/${filename}`, buffer, mime);
    const savedInFirestore = !cloudUrl && (await saveMediaToFirestore(filename, buffer, mime));
    const publicUrl = cloudUrl || (savedInFirestore ? `/api/media/${filename}` : `/uploads/products/${filename}`);

    return NextResponse.json({
      success: true,
      url: publicUrl,
      filename,
      size: file.size,
    });
  } catch (err: any) {
    console.error("Failed to upload product image:", err);
    return NextResponse.json({ error: "Failed to upload image", details: err?.message }, { status: 500 });
  }
}
