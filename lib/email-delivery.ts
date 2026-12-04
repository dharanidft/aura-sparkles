import nodemailer from "nodemailer";

export interface EmailSendPayload {
  to: string;
  subject: string;
  html: string;
  text: string;
  logTag?: string;
}

export interface EmailSendResult {
  success: boolean;
  provider: string;
  error?: string;
}

const PLACEHOLDER_PASSWORDS = new Set([
  "",
  "Your_GoDaddy_Email_Password_Here",
  "your_app_password_here",
]);

function isRealSecret(value?: string): value is string {
  if (!value) return false;
  const trimmed = value.trim();
  return trimmed.length > 0 && !PLACEHOLDER_PASSWORDS.has(trimmed);
}

async function sendViaSmtpTransport(config: {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
  fromName?: string;
  payload: EmailSendPayload;
}): Promise<void> {
  const transporter = nodemailer.createTransport({
    host: config.host,
    port: config.port,
    secure: config.secure,
    auth: {
      user: config.user,
      pass: config.pass,
    },
  });

  await transporter.sendMail({
    from: `"${config.fromName || "Aura Sparkles"}" <${config.user}>`,
    to: config.payload.to,
    subject: config.payload.subject,
    text: config.payload.text,
    html: config.payload.html,
  });
}

/**
 * Shared transactional email dispatcher.
 * Priority: Resend (if verified domain or allowed recipient) -> Configured SMTP -> Gmail SMTP App Password.
 */
export async function sendTransactionalEmail(
  payload: EmailSendPayload
): Promise<EmailSendResult> {
  const cleanTo = payload.to.trim().toLowerCase();
  const tag = payload.logTag || "[Aura Email]";
  const normalizedPayload = { ...payload, to: cleanTo };

  let lastResendError: string | null = null;
  let lastSmtpError: string | null = null;

  // 1. Resend API (if RESEND_API_KEY is configured)
  const resendApiKey = process.env.RESEND_API_KEY?.trim();
  if (isRealSecret(resendApiKey)) {
    try {
      const fromEmail =
        process.env.RESEND_FROM?.trim() || "Aura Sparkles <noreply@aurasparkles.com>";
      const res = await fetch("https://api.resend.com/emails", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${resendApiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          from: fromEmail,
          to: [cleanTo],
          subject: payload.subject,
          html: payload.html,
          text: payload.text,
        }),
      });

      if (res.ok) {
        console.log(`${tag} Dispatched email via Resend to ${cleanTo}`);
        return { success: true, provider: "resend" };
      }

      const errData = await res.json().catch(() => ({}));
      lastResendError = errData.message || `Resend HTTP ${res.status}`;
      console.warn(`${tag} Resend dispatch response:`, errData);
    } catch (err: any) {
      lastResendError = err?.message || "Resend request failed";
      console.warn(`${tag} Resend dispatch failed:`, lastResendError);
    }
  }

  // 2. Primary SMTP (GoDaddy / Custom SMTP / Gmail if SMTP_HOST=smtp.gmail.com)
  const smtpHost = process.env.SMTP_HOST?.trim() || "smtpout.secureserver.net";
  const smtpUser = process.env.SMTP_USER?.trim() || "contact@aurasparkles.com";
  const smtpPass = process.env.SMTP_PASS;

  if (isRealSecret(smtpPass)) {
    try {
      const rawPort = process.env.SMTP_PORT;
      const smtpPort = rawPort ? parseInt(rawPort, 10) : 465;
      const smtpSecure =
        process.env.SMTP_SECURE !== undefined
          ? process.env.SMTP_SECURE === "true"
          : smtpPort === 465;

      await sendViaSmtpTransport({
        host: smtpHost,
        port: smtpPort,
        secure: smtpSecure,
        user: smtpUser,
        pass: smtpPass,
        payload: normalizedPayload,
      });

      console.log(`${tag} Dispatched email via SMTP (${smtpHost}) to ${cleanTo}`);
      return { success: true, provider: "smtp" };
    } catch (err: any) {
      lastSmtpError = err?.message || "SMTP delivery failed";
      console.error(`${tag} SMTP dispatch failed:`, lastSmtpError);
    }
  }

  // 3. Dedicated Gmail SMTP fallback (GMAIL_USER + GMAIL_APP_PASSWORD)
  const gmailUser = process.env.GMAIL_USER?.trim();
  const gmailAppPass = process.env.GMAIL_APP_PASSWORD?.replace(/\s+/g, "");
  if (gmailUser && isRealSecret(gmailAppPass)) {
    try {
      await sendViaSmtpTransport({
        host: "smtp.gmail.com",
        port: 465,
        secure: true,
        user: gmailUser,
        pass: gmailAppPass,
        payload: normalizedPayload,
      });

      console.log(`${tag} Dispatched email via Gmail SMTP to ${cleanTo}`);
      return { success: true, provider: "gmail_smtp" };
    } catch (err: any) {
      lastSmtpError = err?.message || "Gmail SMTP delivery failed";
      console.error(`${tag} Gmail SMTP dispatch failed:`, lastSmtpError);
    }
  }

  if (lastSmtpError) {
    return {
      success: false,
      provider: "smtp",
      error: `Email delivery failed: ${lastSmtpError}`,
    };
  }

  if (lastResendError) {
    const isSandboxRestriction =
      lastResendError.toLowerCase().includes("testing emails to your own email") ||
      lastResendError.toLowerCase().includes("verify a domain");
    return {
      success: false,
      provider: "resend",
      error: isSandboxRestriction
        ? "Email OTP cannot be sent to external Gmail addresses yet: Resend is in sandbox mode (onboarding@resend.dev) and no SMTP_PASS or GMAIL_APP_PASSWORD is configured in .env."
        : lastResendError,
    };
  }

  console.warn(`${tag} Cannot send real email: No active email credentials in .env`);
  return {
    success: false,
    provider: "unconfigured_smtp",
    error:
      "Email delivery service is not configured yet. Configure RESEND_FROM (verified domain), SMTP_PASS, or GMAIL_USER + GMAIL_APP_PASSWORD in .env.",
  };
}
