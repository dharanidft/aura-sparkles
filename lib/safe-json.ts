/**
 * Safely parses a Fetch Response body as JSON without triggering Safari/WebKit's
 * `DOMException: The string did not match the expected pattern.` on non-JSON
 * proxy/gateway HTML responses (e.g. Cloudflare/GoDaddy 502/504 pages).
 */
export async function safeResponseJson<T = Record<string, any>>(
  res: Response
): Promise<T> {
  try {
    const raw = await res.text();
    if (!raw || !raw.trim()) return {} as T;
    return JSON.parse(raw) as T;
  } catch {
    return {} as T;
  }
}

export function getFriendlyClientError(err: unknown, fallback: string): string {
  const msg = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  if (!msg || msg.includes("expected pattern") || msg.includes("JSON Parse error")) {
    return fallback;
  }
  return msg;
}
