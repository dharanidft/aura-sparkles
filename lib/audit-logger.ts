import path from "path";
import crypto from "crypto";
import { ensureJsonFile, readJsonSafeSync, writeJsonAtomicSync } from "./json-store";

export interface AuditLogEntry {
  id: string;
  timestamp: string;
  action: string;
  adminUser: string;
  ip: string;
  userAgent?: string;
  targetResource?: string;
  details?: Record<string, any>;
  severity?: "INFO" | "WARN" | "CRITICAL";
}

const DATA_DIR = path.join(process.cwd(), "data");
const AUDIT_FILE = path.join(DATA_DIR, "admin-audit.json");
const MAX_AUDIT_ENTRIES = 1000;

function ensureAuditFile() {
  ensureJsonFile(AUDIT_FILE, []);
}

export function logAdminAction(entry: Omit<AuditLogEntry, "id" | "timestamp">): void {
  try {
    ensureAuditFile();
    const id = `AUDIT-${crypto.randomBytes(6).toString("hex")}`;
    const timestamp = new Date().toISOString();

    const fullEntry: AuditLogEntry = {
      id,
      timestamp,
      severity: entry.severity || "INFO",
      ...entry,
    };

    let logs = readJsonSafeSync<AuditLogEntry[]>(AUDIT_FILE, []);
    if (!Array.isArray(logs)) logs = [];

    logs.unshift(fullEntry);

    // Keep within capacity
    if (logs.length > MAX_AUDIT_ENTRIES) {
      logs = logs.slice(0, MAX_AUDIT_ENTRIES);
    }

    writeJsonAtomicSync(AUDIT_FILE, logs);

    // Also output to server console for monitoring
    const prefix = fullEntry.severity === "CRITICAL" ? "🔴 [SECURITY ALERT]" : "🛡️ [ADMIN AUDIT]";
    console.log(`${prefix} ${fullEntry.action} by ${fullEntry.adminUser} from ${fullEntry.ip}:`, fullEntry.details || "");
  } catch (err) {
    console.error("[Audit Logger] Failed to record audit log:", err);
  }
}

export function getAuditLogs(limit: number = 100): AuditLogEntry[] {
  try {
    ensureAuditFile();
    const logs = readJsonSafeSync<AuditLogEntry[]>(AUDIT_FILE, []);
    return Array.isArray(logs) ? logs.slice(0, limit) : [];
  } catch {
    return [];
  }
}
