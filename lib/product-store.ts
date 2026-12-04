import fs from "fs";
import path from "path";
import { Product } from "./types";
import { INITIAL_PRODUCTS } from "./products-data";
import { readJsonSafeSync, writeJsonAtomicSync } from "./json-store";

const DATA_DIR = path.join(process.cwd(), "data");
const PRODUCTS_FILE = path.join(DATA_DIR, "products.json");
const UPLOADS_DIR = path.join(process.cwd(), "public", "uploads", "products");

export function ensureProductStoreDirectories(): void {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(UPLOADS_DIR)) {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  }
}

function deriveDeterministicSku(product: Product): string {
  if (product.sku && product.sku.trim()) return product.sku.trim();
  const cleanId = product.id.replace(/[^a-zA-Z0-9-]/g, "").toUpperCase();
  return `AURA-${cleanId}`;
}

function normalizeProductContract(products: Product[]): { normalized: Product[]; changed: boolean } {
  let changed = false;
  const normalized = products.map((p) => {
    const sku = deriveDeterministicSku(p);
    const stockCount = typeof p.stockCount === "number" && Number.isFinite(p.stockCount) ? Math.max(0, p.stockCount) : 0;
    const inStock = stockCount > 0 ? Boolean(p.inStock) : false;
    if (p.sku !== sku || p.stockCount !== stockCount || p.inStock !== inStock) {
      changed = true;
      return { ...p, sku, stockCount, inStock };
    }
    return p;
  });
  return { normalized, changed };
}

/**
 * Returns authoritative list of products.
 * Reads from data/products.json if available; merges with INITIAL_PRODUCTS to guarantee
 * all official items and SEO attributes are preserved.
 */
export function getAuthoritativeProducts(): Product[] {
  ensureProductStoreDirectories();
  try {
    if (fs.existsSync(PRODUCTS_FILE)) {
      const parsed = readJsonSafeSync<Product[]>(PRODUCTS_FILE, []);
      if (Array.isArray(parsed) && parsed.length > 0) {
        // Merge missing initial products if any were newly defined
        const existingSlugs = new Set(parsed.map((p: Product) => p.slug));
        const missingInitial = INITIAL_PRODUCTS.filter((ip) => !existingSlugs.has(ip.slug));
        const combined = missingInitial.length > 0 ? [...parsed, ...missingInitial] : parsed;
        const { normalized, changed } = normalizeProductContract(combined);
        if (missingInitial.length > 0 || changed) {
          writeJsonAtomicSync(PRODUCTS_FILE, normalized);
        }
        return normalized;
      }
    }
  } catch (err) {
    console.error("Error reading authoritative products store:", err);
  }
  const { normalized } = normalizeProductContract(INITIAL_PRODUCTS);
  return normalized;
}

/**
 * Saves authoritative list of products to data/products.json.
 */
export function saveAuthoritativeProducts(products: Product[]): void {
  ensureProductStoreDirectories();
  try {
    const { normalized } = normalizeProductContract(products);
    writeJsonAtomicSync(PRODUCTS_FILE, normalized);
  } catch (err) {
    console.error("Error writing authoritative products store:", err);
    throw err;
  }
}

/**
 * Finds a single product by its slug from authoritative store.
 */
export function getAuthoritativeProductBySlug(slug: string): Product | undefined {
  const products = getAuthoritativeProducts();
  return products.find((p) => p.slug === slug);
}

/**
 * Updates a specific product in authoritative store.
 */
export function updateAuthoritativeProduct(id: string, updates: Partial<Product>): Product | null {
  const products = getAuthoritativeProducts();
  const idx = products.findIndex((p) => p.id === id);
  if (idx === -1) return null;

  const updated = { ...products[idx], ...updates };
  if (typeof updated.stockCount === "number") {
    updated.stockCount = Math.max(0, updated.stockCount);
    if (updated.stockCount === 0) {
      updated.inStock = false;
    } else if (updates.inStock === undefined && updated.stockCount > 0 && !products[idx].inStock) {
      updated.inStock = true;
    }
  }
  products[idx] = updated;
  saveAuthoritativeProducts(products);
  return products[idx];
}

/**
 * Validates and atomically decrements stock for a batch of ordered items.
 * Returns { success: true } or { success: false, error } without mutating if any item lacks stock.
 */
export function decrementProductInventory(
  lineItems: Array<{ productId: string; quantity: number }>
): { success: boolean; error?: string } {
  const products = getAuthoritativeProducts();
  const requestedTotals = new Map<string, number>();

  for (const li of lineItems) {
    const qty = Math.max(1, Math.floor(li.quantity || 1));
    requestedTotals.set(li.productId, (requestedTotals.get(li.productId) || 0) + qty);
  }

  for (const [productId, qty] of Array.from(requestedTotals.entries())) {
    const prod = products.find((p) => p.id === productId);
    if (!prod) {
      return { success: false, error: `Product not found in authoritative catalogue: ${productId}` };
    }
    if (!prod.inStock || prod.stockCount < qty) {
      return {
        success: false,
        error: `Insufficient inventory for ${prod.name}. Available: ${prod.stockCount}, Requested: ${qty}`,
      };
    }
  }

  const updatedProducts = products.map((p) => {
    const qty = requestedTotals.get(p.id);
    if (!qty) return p;
    const nextStock = Math.max(0, p.stockCount - qty);
    return {
      ...p,
      stockCount: nextStock,
      inStock: nextStock > 0,
    };
  });

  saveAuthoritativeProducts(updatedProducts);
  return { success: true };
}

/**
 * Restores stock when a pending/confirmed order is cancelled.
 */
export function restoreProductInventory(
  lineItems: Array<{ productId: string; quantity: number }>
): void {
  const products = getAuthoritativeProducts();
  const restoreTotals = new Map<string, number>();

  for (const li of lineItems) {
    const qty = Math.max(0, Math.floor(li.quantity || 0));
    if (qty > 0) {
      restoreTotals.set(li.productId, (restoreTotals.get(li.productId) || 0) + qty);
    }
  }

  if (restoreTotals.size === 0) return;

  const updatedProducts = products.map((p) => {
    const qty = restoreTotals.get(p.id);
    if (!qty) return p;
    const nextStock = p.stockCount + qty;
    return {
      ...p,
      stockCount: nextStock,
      inStock: nextStock > 0,
    };
  });

  saveAuthoritativeProducts(updatedProducts);
}

/**
 * Resets products to official defaults.
 */
export function resetAuthoritativeProducts(): Product[] {
  ensureProductStoreDirectories();
  const { normalized } = normalizeProductContract(INITIAL_PRODUCTS);
  try {
    writeJsonAtomicSync(PRODUCTS_FILE, normalized);
  } catch (err) {
    console.error("Error resetting authoritative products store:", err);
  }
  return normalized;
}
