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

let scriptPromise: Promise<void> | null = null;

export function isMsg91WidgetConfigured(): boolean {
  return (
    typeof window !== "undefined" &&
    Boolean(MSG91_WIDGET_ID.trim()) &&
    Boolean(MSG91_TOKEN_AUTH.trim())
  );
}

function loadMsg91ProviderScript(): Promise<void> {
  if (typeof window === "undefined") {
    return Promise.reject(new Error("MSG91 widget can only run in browser."));
  }
  if (typeof window.initSendOTP === "function") {
    return Promise.resolve();
  }
  if (scriptPromise) return scriptPromise;

  scriptPromise = new Promise<void>((resolve, reject) => {
    let idx = 0;
    const attempt = () => {
      if (idx >= MSG91_WIDGET_URLS.length) {
        scriptPromise = null;
        reject(new Error("Failed to load MSG91 OTP provider script."));
        return;
      }
      const script = document.createElement("script");
      script.src = MSG91_WIDGET_URLS[idx];
      script.async = true;
      script.onload = () => {
        if (typeof window.initSendOTP === "function") {
          resolve();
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

  return scriptPromise;
}

/**
 * Opens MSG91's built-in OTP widget modal (which handles its own Captcha & OTP UI)
 * and resolves with the verified MSG91 access token once the user completes OTP.
 */
export async function openMsg91WidgetLogin(
  identifier: string
): Promise<{ success: boolean; accessToken?: string; error?: string }> {
  try {
    await loadMsg91ProviderScript();
    if (typeof window.initSendOTP !== "function") {
      return { success: false, error: "MSG91 widget is not ready." };
    }
    const clean = identifier.replace(/^\+/, "");
    return await new Promise((resolve) => {
      let settled = false;
      window.initSendOTP!({
        widgetId: MSG91_WIDGET_ID,
        tokenAuth: MSG91_TOKEN_AUTH,
        identifier: clean,
        exposeMethods: false,
        success: (data: any) => {
          if (settled) return;
          settled = true;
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
        failure: (err: any) => {
          if (settled) return;
          settled = true;
          resolve({
            success: false,
            error: err?.message || err?.reason || "OTP verification failed or was cancelled.",
          });
        },
      });
    });
  } catch (err: any) {
    return { success: false, error: err?.message || "Failed to initialize MSG91 OTP." };
  }
}
