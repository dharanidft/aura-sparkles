import fs from "fs";
import path from "path";
import crypto from "crypto";

const fileQueues = new Map<string, Promise<unknown>>();

/**
 * Ensures parent directory exists and optionally seeds a file with default content.
 */
export function ensureJsonFile(filePath: string, defaultContent: unknown = []): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  if (!fs.existsSync(filePath)) {
    writeJsonAtomicSync(filePath, defaultContent);
  }
}

/**
 * Atomically writes JSON to disk using a temporary file in the same directory + rename.
 * Prevents truncated or corrupted JSON files on crash or concurrent reads.
 */
export function writeJsonAtomicSync(filePath: string, data: unknown): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const serialized = JSON.stringify(data, null, 2);
  const tmpName = `.tmp-${path.basename(filePath)}-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
  const tmpPath = path.join(dir, tmpName);
  try {
    fs.writeFileSync(tmpPath, serialized, "utf8");
    fs.renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {}
    throw err;
  }
}

/**
 * Reads and parses a JSON file safely with a fallback value.
 */
export function readJsonSafeSync<T>(filePath: string, fallback: T): T {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    const raw = fs.readFileSync(filePath, "utf8");
    if (!raw.trim()) return fallback;
    return JSON.parse(raw) as T;
  } catch (err) {
    console.error(`[JSON Store] Error reading ${path.basename(filePath)}:`, err);
    return fallback;
  }
}

/**
 * Serializes async read-modify-write operations on the same JSON file in-process.
 */
export function withFileMutex<T>(filePath: string, fn: () => Promise<T> | T): Promise<T> {
  const key = path.resolve(filePath);
  const prev = fileQueues.get(key) || Promise.resolve();
  const next = prev.then(
    () => fn(),
    () => fn()
  );
  fileQueues.set(
    key,
    next.catch(() => undefined)
  );
  return next;
}
