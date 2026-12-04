declare global {
  interface Window {
    initSendOTP?: (config: Record<string, any>) => void;
    sendOtp?: (
      identifier: string,
      success?: (data: any) => void,
      failure?: (error: any) => void
    ) => void;
    verifyOtp?: (
      otp: string | number,
      success?: (data: any) => void,
      failure?: (error: any) => void,
      reqId?: string
    ) => void;
  }
}

const MSG91_WIDGET_URLS = [
  "https://verify.msg91.com/otp-provider.js",
  "https://verify.phone91.com/otp-provider.js",
];

const MSG91_WIDGET_ID = process.env.NEXT_PUBLIC_MSG91_WIDGET_ID || "";
const MSG91_TOKEN_AUTH = process.env.NEXT_PUBLIC_MSG91_TOKEN_AUTH || "";

let loadPromise: Promise<void> | null = null;

export function isMsg91WidgetConfigured(): boolean {
  return (
    typeof window !== "undefined" &&
    Boolean(MSG91_WIDGET_ID.trim()) &&
    Boolean(MSG91_TOKEN_AUTH.trim())
  );
}

function loadMsg91Script(): Promise<void> {
  if (typeof window === "undefined") {
    return Promise.reject(new Error("MSG91 widget can only run in browser."));
  }
  if (typeof window.initSendOTP === "function" && typeof window.sendOtp === "function") {
    return Promise.resolve();
  }
  if (loadPromise) return loadPromise;

  loadPromise = new Promise<void>((resolve, reject) => {
    let idx = 0;
    const attempt = () => {
      if (idx >= MSG91_WIDGET_URLS.length) {
        loadPromise = null;
        reject(new Error("Failed to load MSG91 OTP provider script."));
        return;
      }
      const script = document.createElement("script");
      script.src = MSG91_WIDGET_URLS[idx];
      script.async = true;
      script.onload = () => {
        if (typeof window.initSendOTP === "function") {
          window.initSendOTP({
            widgetId: MSG91_WIDGET_ID,
            tokenAuth: MSG91_TOKEN_AUTH,
            exposeMethods: true,
            success: () => {},
            failure: () => {},
          });
          // initSendOTP fetches widget config asynchronously before attaching window.sendOtp
          const startedAt = Date.now();
          const waitForMethods = () => {
            if (typeof window.sendOtp === "function") {
              resolve();
            } else if (Date.now() - startedAt > 6000) {
              loadPromise = null;
              reject(new Error("MSG91 OTP widget timed out while initializing."));
            } else {
              setTimeout(waitForMethods, 100);
            }
          };
          waitForMethods();
        } else {
          idx++;
          attempt();
        }
      };
      script.onerror = () => {
        idx++;
        attempt();
      };
      document.head.appendChild(script);
    };
    attempt();
  });

  return loadPromise;
}

export async function sendMsg91WidgetOtp(
  identifier: string
): Promise<{ success: boolean; error?: string }> {
  try {
    await loadMsg91Script();
    if (typeof window.sendOtp !== "function") {
      return { success: false, error: "MSG91 sendOtp method is not ready." };
    }
    const clean = identifier.replace(/^\+/, "");
    return await new Promise((resolve) => {
      window.sendOtp!(
        clean,
        () => resolve({ success: true }),
        (err: any) =>
          resolve({
            success: false,
            error: err?.message || err?.reason || "Failed to send OTP via MSG91.",
          })
      );
    });
  } catch (err: any) {
    return { success: false, error: err?.message || "Failed to initialize MSG91 OTP." };
  }
}

export async function verifyMsg91WidgetOtp(
  otpCode: string
): Promise<{ success: boolean; accessToken?: string; error?: string }> {
  try {
    await loadMsg91Script();
    if (typeof window.verifyOtp !== "function") {
      return { success: false, error: "MSG91 verifyOtp method is not ready." };
    }
    return await new Promise((resolve) => {
      window.verifyOtp!(
        otpCode.trim(),
        (data: any) => {
          const token =
            typeof data === "string"
              ? data
              : data?.message || data?.token || data?.accessToken;
          if (!token) {
            resolve({ success: false, error: "MSG91 did not return a verification token." });
            return;
          }
          resolve({ success: true, accessToken: String(token) });
        },
        (err: any) =>
          resolve({
            success: false,
            error: err?.message || err?.reason || "Invalid OTP code.",
          })
      );
    });
  } catch (err: any) {
    return { success: false, error: err?.message || "Failed to verify OTP via MSG91." };
  }
}
