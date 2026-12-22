import { NextResponse } from "next/server";
import path from "path";
import { getAuthoritativeProducts } from "@/lib/product-store";
import { hydrateJsonFromCloud } from "@/lib/json-store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const PRODUCTS_FILE = path.join(process.cwd(), "data", "products.json");

export async function GET() {
  await hydrateJsonFromCloud(PRODUCTS_FILE);
  const products = getAuthoritativeProducts();
  return NextResponse.json(
    { success: true, products },
    {
      headers: {
        "Cache-Control": "no-store, no-cache, must-revalidate, proxy-revalidate",
        "Pragma": "no-cache",
        "Expires": "0",
      },
    }
  );
}
