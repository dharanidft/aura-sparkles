import fs from "fs";
import path from "path";
import crypto from "crypto";
import { StoredOrder } from "./upi-types";
import { ensureJsonFile, readJsonSafeSync, writeJsonAtomicSync } from "./json-store";

const DATA_DIR = path.join(process.cwd(), "data");
const ORDERS_FILE = path.join(DATA_DIR, "orders.json");
const UPLOADS_DIR = path.join(DATA_DIR, "payment-proofs");

function ensureDirectories() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(UPLOADS_DIR)) {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  }
  ensureJsonFile(ORDERS_FILE, []);
}

export function getAllStoredOrders(): StoredOrder[] {
  ensureDirectories();
  const parsed = readJsonSafeSync<StoredOrder[]>(ORDERS_FILE, []);
  return Array.isArray(parsed) ? parsed : [];
}

export function getStoredOrderById(orderId: string): StoredOrder | null {
  const orders = getAllStoredOrders();
  return orders.find((o) => o.orderId.toUpperCase() === orderId.toUpperCase()) || null;
}

export function saveStoredOrder(order: StoredOrder): void {
  ensureDirectories();
  const orders = getAllStoredOrders();
  const existingIdx = orders.findIndex((o) => o.orderId === order.orderId);
  if (existingIdx >= 0) {
    orders[existingIdx] = order;
  } else {
    orders.unshift(order);
  }
  writeJsonAtomicSync(ORDERS_FILE, orders);
}

export function generateAuraOrderId(): string {
  ensureDirectories();
  const year = new Date().getFullYear();
  const orders = getAllStoredOrders();
  const prefix = `AURA-${year}-`;
  let maxSeq = 0;

  for (const ord of orders) {
    if (ord.orderId && ord.orderId.startsWith(prefix)) {
      const seqPart = parseInt(ord.orderId.slice(prefix.length), 10);
      if (!Number.isNaN(seqPart) && seqPart > maxSeq) {
        maxSeq = seqPart;
      }
    }
  }

  let nextSeq = maxSeq + 1;
  let candidate = `${prefix}${nextSeq.toString().padStart(6, "0")}`;
  const existingIds = new Set(orders.map((o) => o.orderId.toUpperCase()));
  while (existingIds.has(candidate.toUpperCase())) {
    nextSeq += 1;
    candidate = `${prefix}${nextSeq.toString().padStart(6, "0")}`;
  }
  return candidate;
}

export function generateAccessKey(): string {
  return crypto.randomBytes(24).toString("hex");
}

export function getUploadsDirectory(): string {
  ensureDirectories();
  return UPLOADS_DIR;
}

export function sanitizeFileName(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, "_");
}
