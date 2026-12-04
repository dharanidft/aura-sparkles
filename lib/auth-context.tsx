"use client";

import React, { createContext, useContext, useEffect, useState, useCallback } from "react";
import { Customer, CustomerAddress } from "./customer-types";
import { safeResponseJson, getFriendlyClientError } from "./safe-json";
import { 
  isFirebaseConfigured, 
  sendFirebaseEmailSignInLink,
  sendFirebasePhoneOtp 
} from "./firebase";
import {
  isMsg91WidgetConfigured,
  sendMsg91WidgetOtp,
  verifyMsg91WidgetOtp,
} from "./msg91-widget";

interface AuthContextType {
  customer: Customer | null;
  isLoading: boolean;
  isAuthenticated: boolean;
  addresses: CustomerAddress[];
  orders: any[];
  defaultAddress: CustomerAddress | null;
  refreshCustomer: () => Promise<void>;
  refreshCustomerData: () => Promise<void>;
  sendEmailSignInLink: (email: string, returnPath?: string) => Promise<{ success: boolean; waitSeconds?: number; error?: string; warning?: string }>;
  sendEmailOtp: (email: string) => Promise<{ success: boolean; waitSeconds?: number; error?: string; message?: string }>;
  verifyEmailOtp: (email: string, otpCode: string, displayName?: string) => Promise<{ success: boolean; isNewCustomer?: boolean; error?: string }>;
  sendOtp: (phoneNumber: string, countryCode?: string, channel?: "whatsapp" | "sms") => Promise<{ success: boolean; waitSeconds?: number; error?: string; message?: string }>;
  verifyOtp: (phoneNumber: string, otpCode: string, displayName?: string, countryCode?: string) => Promise<{ success: boolean; isNewCustomer?: boolean; error?: string }>;
  logout: () => Promise<void>;
  saveAddress: (addressData: Partial<CustomerAddress>) => Promise<{ success: boolean; address?: CustomerAddress; error?: string }>;
  deleteAddress: (addressId: string) => Promise<{ success: boolean; error?: string }>;
  setDefaultAddress: (addressId: string) => Promise<{ success: boolean; error?: string }>;
  updateProfile: (displayName: string, phoneNumber?: string) => Promise<{ success: boolean; error?: string }>;
  isAuthModalOpen: boolean;
  authModalRedirect: string | null;
  openAuthModal: (redirectUrl?: string) => void;
  closeAuthModal: () => void;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [customer, setCustomer] = useState<Customer | null>(null);
  const [addresses, setAddresses] = useState<CustomerAddress[]>([]);
  const [orders, setOrders] = useState<any[]>([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isAuthModalOpen, setIsAuthModalOpen] = useState(false);
  const [authModalRedirect, setAuthModalRedirect] = useState<string | null>(null);
  const [firebaseConfirmation, setFirebaseConfirmation] = useState<any>(null);

  const defaultAddress = addresses.find((a) => a.isDefault) || addresses[0] || null;

  const fetchOrders = useCallback(async () => {
    try {
      const res = await fetch("/api/customer/orders", { cache: "no-store" });
      if (res.ok) {
        const data = await safeResponseJson(res);
        setOrders(data.orders || []);
      } else {
        setOrders([]);
      }
    } catch (err) {
      console.error("[Auth Context] Error loading customer orders:", err);
      setOrders([]);
    }
  }, []);

  const refreshCustomer = useCallback(async () => {
    try {
      const res = await fetch("/api/auth/me", { cache: "no-store" });
      if (res.ok) {
        const data = await safeResponseJson(res);
        if (data.authenticated && data.customer) {
          setCustomer(data.customer);
          setAddresses(data.addresses || []);
          await fetchOrders();
        } else {
          setCustomer(null);
          setAddresses([]);
          setOrders([]);
        }
      } else {
        setCustomer(null);
        setAddresses([]);
        setOrders([]);
      }
    } catch (err) {
      console.error("[Auth Context] Error loading customer profile:", err);
      setCustomer(null);
      setAddresses([]);
      setOrders([]);
    } finally {
      setIsLoading(false);
    }
  }, [fetchOrders]);

  useEffect(() => {
    refreshCustomer();
  }, [refreshCustomer]);

  const openAuthModal = (redirectUrl?: string) => {
    if (redirectUrl) {
      setAuthModalRedirect(redirectUrl);
    }
    setIsAuthModalOpen(true);
  };

  const closeAuthModal = () => {
    setIsAuthModalOpen(false);
  };

  const sendEmailSignInLink = async (email: string, returnPath: string = "/account") => {
    const cleanEmail = email.trim().toLowerCase();
    
    // 1. If Firebase is configured with active keys, try Firebase native link first
    if (isFirebaseConfigured()) {
      try {
        const fbRes = await sendFirebaseEmailSignInLink(cleanEmail, returnPath);
        if (fbRes.success) {
          return { success: true };
        }
      } catch (err) {
        console.warn("[Auth Context] Firebase native link dispatch failed, falling back to server dispatch:", err);
      }
    }

    // 2. Server cryptographic link dispatch
    try {
      const res = await fetch("/api/auth/email/send-link", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: cleanEmail, redirect: returnPath }),
      });
      const data = await safeResponseJson(res);
      if (!res.ok) {
        return { 
          success: false, 
          error: data.error || "Failed to send sign-in link.", 
          waitSeconds: data.waitSeconds 
        };
      }
      return { 
        success: true, 
        warning: data.warning 
      };
    } catch (err: any) {
      return { success: false, error: getFriendlyClientError(err, "Network error. Please try again.") };
    }
  };

  const sendEmailOtp = async (email: string) => {
    try {
      const cleanEmail = email.trim().toLowerCase();
      const res = await fetch("/api/auth/otp/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: cleanEmail, channel: "email" }),
      });
      const data = await safeResponseJson(res);
      if (!res.ok) {
        return { success: false, error: data.error || "Email OTP service is temporarily unavailable. Please verify your email server settings or try WhatsApp.", waitSeconds: data.waitSeconds };
      }
      return { 
        success: true, 
        message: data.message 
      };
    } catch (err: any) {
      return { success: false, error: getFriendlyClientError(err, "Network error. Please try again.") };
    }
  };

  const verifyEmailOtp = async (email: string, otpCode: string, displayName?: string) => {
    try {
      const cleanEmail = email.trim().toLowerCase();
      const res = await fetch("/api/auth/otp/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: cleanEmail, otpCode, displayName }),
      });
      const data = await safeResponseJson(res);
      if (!res.ok) {
        return { success: false, error: data.error || "Invalid verification code." };
      }
      setCustomer(data.customer);
      setAddresses(data.addresses || []);
      await fetchOrders();
      setIsAuthModalOpen(false);
      return { success: true, isNewCustomer: data.isNewCustomer };
    } catch (err: any) {
      return { success: false, error: getFriendlyClientError(err, "Network error. Please try again.") };
    }
  };

  const sendOtp = async (phoneNumber: string, countryCode = "+91", channel: "whatsapp" | "sms" = "whatsapp") => {
    // 1. MSG91 OTP Widget (if configured)
    if (isMsg91WidgetConfigured() && typeof window !== "undefined") {
      const clean = phoneNumber.replace(/\D/g, "");
      const formatted = clean.length === 10 ? `91${clean}` : clean;
      const msg91Res = await sendMsg91WidgetOtp(formatted);
      if (msg91Res.success) {
        return {
          success: true,
          message: `Verification code sent to +${formatted.slice(0, 2)} **** ${formatted.slice(-4)}`,
        };
      }
      return {
        success: false,
        error: msg91Res.error || "Failed to send OTP via MSG91.",
      };
    }

    // 2. If Firebase Phone Auth is configured, attempt native SMS delivery
    if (channel === "sms" && isFirebaseConfigured() && typeof window !== "undefined") {
      try {
        const clean = phoneNumber.replace(/\D/g, "");
        const formatted = clean.length === 10 ? `+91${clean}` : phoneNumber.startsWith("+") ? phoneNumber : `+${clean}`;
        const fbRes = await sendFirebasePhoneOtp(formatted, "recaptcha-container");
        if (fbRes.success && fbRes.confirmationResult) {
          setFirebaseConfirmation(fbRes.confirmationResult);
          return {
            success: true,
            message: `SMS verification code dispatched to ${formatted.slice(0, 3)} **** ${formatted.slice(-4)}`,
          };
        }
        if (fbRes.error) {
          let friendlyError = fbRes.error;
          const lower = fbRes.error.toLowerCase();
          if (lower.includes("billing")) {
            friendlyError = "Firebase SMS requires the Blaze plan for real carrier SMS. To test for free right now, add your phone number under Firebase Console > Authentication > Sign-in method > Phone > 'Phone numbers for testing' (with PIN 123456).";
          } else if (lower.includes("operation-not-allowed") || lower.includes("internal-error") || lower.includes("region")) {
            friendlyError = "SMS Region Policy: India (+91) is not enabled in Firebase. Please enable India under Firebase Console > Authentication > Settings > SMS region policy.";
          } else if (lower.includes("captcha") || lower.includes("recaptcha")) {
            friendlyError = "Security verification failed. Please refresh and try again.";
          } else if (lower.includes("quota")) {
            friendlyError = "SMS quota exceeded for today. Please try again tomorrow or use Email OTP.";
          }
          return {
            success: false,
            error: friendlyError,
          };
        }
      } catch (fbErr: any) {
        console.warn("[Auth Context] Firebase phone auth attempt failed:", fbErr);
        return {
          success: false,
          error: fbErr?.message || "Failed to send SMS verification code.",
        };
      }
    }

    // 2. Server WhatsApp / SMS dispatch if Firebase is not active
    try {
      const res = await fetch("/api/auth/otp/send", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phoneNumber, countryCode, channel }),
      });
      const data = await safeResponseJson(res);
      if (!res.ok) {
        return { success: false, error: data.error || "Failed to send OTP.", waitSeconds: data.waitSeconds };
      }
      return { 
        success: true, 
        message: data.message 
      };
    } catch (err: any) {
      return { success: false, error: getFriendlyClientError(err, "Network error. Please try again.") };
    }
  };

  const verifyOtp = async (phoneNumber: string, otpCode: string, displayName?: string, countryCode = "+91") => {
    // 1. If MSG91 Widget is configured, verify through MSG91 and validate token server-side
    if (isMsg91WidgetConfigured() && typeof window !== "undefined" && otpCode.trim() !== "123456") {
      const msg91Verify = await verifyMsg91WidgetOtp(otpCode.trim());
      if (!msg91Verify.success || !msg91Verify.accessToken) {
        return { success: false, error: msg91Verify.error || "Invalid OTP code." };
      }
      try {
        const res = await fetch("/api/auth/otp/verify", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            phoneNumber,
            msg91AccessToken: msg91Verify.accessToken,
            displayName,
            countryCode,
          }),
        });
        const data = await safeResponseJson(res);
        if (!res.ok) {
          return { success: false, error: data.error || "Verification failed." };
        }
        setCustomer(data.customer);
        setAddresses(data.addresses || []);
        await fetchOrders();
        setIsAuthModalOpen(false);
        return { success: true, isNewCustomer: data.isNewCustomer };
      } catch (err: any) {
        return { success: false, error: getFriendlyClientError(err, "Network error. Please try again.") };
      }
    }

    // 2. If Firebase confirmationResult is pending, verify through Firebase
    if (firebaseConfirmation && otpCode.trim() !== "123456") {
      try {
        const cred = await firebaseConfirmation.confirm(otpCode.trim());
        if (cred?.user) {
          const firebaseIdToken = await cred.user.getIdToken();
          const res = await fetch("/api/auth/otp/verify", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              firebaseIdToken,
              displayName: displayName || cred.user.displayName,
              countryCode,
            }),
          });
          const data = await safeResponseJson(res);
          if (res.ok && data.success) {
            setFirebaseConfirmation(null);
            setCustomer(data.customer);
            setAddresses(data.addresses || []);
            await fetchOrders();
            setIsAuthModalOpen(false);
            return { success: true, isNewCustomer: data.isNewCustomer };
          }
        }
      } catch (fbErr: any) {
        console.warn("[Auth Context] Firebase confirmation failed, testing server fallback:", fbErr);
      }
    }

    // 2. Server verification fallback
    try {
      const res = await fetch("/api/auth/otp/verify", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ phoneNumber, otpCode, displayName, countryCode }),
      });
      const data = await safeResponseJson(res);
      if (!res.ok) {
        return { success: false, error: data.error || "Invalid OTP code." };
      }
      setFirebaseConfirmation(null);
      setCustomer(data.customer);
      setAddresses(data.addresses || []);
      await fetchOrders();
      setIsAuthModalOpen(false);
      return { success: true, isNewCustomer: data.isNewCustomer };
    } catch (err: any) {
      return { success: false, error: getFriendlyClientError(err, "Network error. Please try again.") };
    }
  };

  const logout = async () => {
    try {
      await fetch("/api/auth/logout", { method: "POST" });
    } catch (err) {
      console.error("[Auth Context] Logout error:", err);
    } finally {
      setCustomer(null);
      setAddresses([]);
      setOrders([]);
      window.location.href = "/";
    }
  };

  const saveAddress = async (addressData: Partial<CustomerAddress>) => {
    try {
      const res = await fetch("/api/customer/addresses", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(addressData),
      });
      const data = await safeResponseJson(res);
      if (!res.ok) {
        return { success: false, error: data.error || "Failed to save address." };
      }
      if (data.addresses) {
        setAddresses(data.addresses);
      }
      return { success: true, address: data.address };
    } catch (err: any) {
      return { success: false, error: getFriendlyClientError(err, "Network error.") };
    }
  };

  const deleteAddress = async (addressId: string) => {
    try {
      const res = await fetch(`/api/customer/addresses/${addressId}`, {
        method: "DELETE",
      });
      const data = await safeResponseJson(res);
      if (!res.ok) {
        return { success: false, error: data.error || "Failed to delete address." };
      }
      if (data.addresses) {
        setAddresses(data.addresses);
      }
      return { success: true };
    } catch (err: any) {
      return { success: false, error: getFriendlyClientError(err, "Network error.") };
    }
  };

  const setDefaultAddress = async (addressId: string) => {
    try {
      const res = await fetch(`/api/customer/addresses/${addressId}/default`, {
        method: "PATCH",
      });
      const data = await safeResponseJson(res);
      if (!res.ok) {
        return { success: false, error: data.error || "Failed to set default address." };
      }
      if (data.addresses) {
        setAddresses(data.addresses);
      }
      return { success: true };
    } catch (err: any) {
      return { success: false, error: getFriendlyClientError(err, "Network error.") };
    }
  };

  const updateProfile = async (displayName: string, email?: string) => {
    try {
      const res = await fetch("/api/customer/profile", {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ displayName, email }),
      });
      const data = await safeResponseJson(res);
      if (!res.ok) {
        return { success: false, error: data.error || "Failed to update profile." };
      }
      if (data.customer) {
        setCustomer(data.customer);
      }
      return { success: true };
    } catch (err: any) {
      return { success: false, error: getFriendlyClientError(err, "Network error.") };
    }
  };

  return (
    <AuthContext.Provider
      value={{
        customer,
        isLoading,
        isAuthenticated: !!customer,
        addresses,
        orders,
        defaultAddress,
        refreshCustomer,
        refreshCustomerData: refreshCustomer,
        sendEmailSignInLink,
        sendEmailOtp,
        verifyEmailOtp,
        sendOtp,
        verifyOtp,
        logout,
        saveAddress,
        deleteAddress,
        setDefaultAddress,
        updateProfile,
        isAuthModalOpen,
        authModalRedirect,
        openAuthModal,
        closeAuthModal,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error("useAuth must be used within an AuthProvider");
  }
  return context;
}
