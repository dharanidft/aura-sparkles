import { NextResponse } from "next/server";
import { readMediaFromFirestore } from "@/lib/firebase-cloud";

export const runtime = "nodejs";

export async function GET(
  _request: Request,
  { params }: { params: { filename: string } }
) {
  const filename = params.filename;
  if (!filename || !/^[a-zA-Z0-9._-]+$/.test(filename)) {
    return NextResponse.json({ error: "Invalid filename." }, { status: 400 });
  }

  const media = await readMediaFromFirestore(filename);
  if (!media) {
    return NextResponse.json({ error: "Media not found." }, { status: 404 });
  }

  return new NextResponse(new Uint8Array(media.buffer), {
    status: 200,
    headers: {
      "Content-Type": media.contentType,
      "Cache-Control": "public, max-age=31536000, immutable",
    },
  });
}
