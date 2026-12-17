import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { setUnauthorizedHandler } from "../api/uploadsApi.js";
import { isSupabaseConfigured, supabase, supabaseConfigError } from "../lib/supabase.js";

const AuthContext = createContext(null);

function parseUrlAuthFeedback() {
  if (typeof window === "undefined") return { error: "", notice: "" };
  const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ""));
  const searchParams = new URLSearchParams(window.location.search);

  const errorDesc =
    hashParams.get("error_description") || searchParams.get("error_description") || "";
  const type = hashParams.get("type") || searchParams.get("type") || "";

  let notice = "";
  if (type === "signup" || type === "email") {
    notice = "Email verified. You are ready to sign in.";
  }

  return {
    error: errorDesc ? decodeURIComponent(errorDesc.replaceAll("+", " ")) : "",
    notice,
  };
}

export function AuthProvider({ children }) {
  const [session, setSession] = useState(null);
  const [loading, setLoading] = useState(isSupabaseConfigured);
  const [authMode, setAuthMode] = useState("login");
  const [authError, setAuthError] = useState(() => parseUrlAuthFeedback().error);
  const [authNotice, setAuthNotice] = useState(() => parseUrlAuthFeedback().notice);

  useEffect(() => {
    setUnauthorizedHandler(async () => {
      setSession(null);
      setAuthMode("login");
      setAuthError("Your session has expired. Please sign in again.");
      if (supabase) {
        await supabase.auth.signOut({ scope: "local" }).catch(() => {});
      }
    });

    return () => setUnauthorizedHandler(null);
  }, []);

  useEffect(() => {
    if (!isSupabaseConfigured || !supabase) {
      setLoading(false);
      return undefined;
    }

    let active = true;

    supabase.auth
      .getSession()
      .then(({ data, error }) => {
        if (!active) return;
        if (error) {
          setAuthError(error.message || "Unable to restore your authentication session.");
        }
        setSession(data?.session ?? null);
        setLoading(false);
      })
      .catch(() => {
        if (!active) return;
        setLoading(false);
      });

    const { data: subscriptionData } = supabase.auth.onAuthStateChange((event, nextSession) => {
      if (!active) return;
      setSession(nextSession ?? null);

      if (event === "PASSWORD_RECOVERY") {
        setAuthMode("recovery");
        setAuthError("");
      } else if (event === "SIGNED_IN") {
        setAuthError("");
      } else if (event === "SIGNED_OUT") {
        setAuthMode("login");
      }

      setLoading(false);
    });

    return () => {
      active = false;
      subscriptionData?.subscription?.unsubscribe();
    };
  }, []);

  const signIn = useCallback(async ({ email, password }) => {
    if (!supabase) throw new Error("Authentication is not configured.");
    const { data, error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) throw error;
    setAuthError("");
    setAuthNotice("");
    return data;
  }, []);

  const signUp = useCallback(async ({ email, password }) => {
    if (!supabase) throw new Error("Authentication is not configured.");
    const redirectTo = typeof window !== "undefined" ? window.location.origin : undefined;
    const { data, error } = await supabase.auth.signUp({
      email,
      password,
      options: redirectTo ? { emailRedirectTo: redirectTo } : undefined,
    });
    if (error) throw error;
    return data;
  }, []);

  const resendConfirmation = useCallback(async (email) => {
    if (!supabase) throw new Error("Authentication is not configured.");
    const redirectTo = typeof window !== "undefined" ? window.location.origin : undefined;
    const { error } = await supabase.auth.resend({
      type: "signup",
      email,
      options: redirectTo ? { emailRedirectTo: redirectTo } : undefined,
    });
    if (error) throw error;
  }, []);

  const requestPasswordReset = useCallback(async (email) => {
    if (!supabase) throw new Error("Authentication is not configured.");
    const redirectTo = typeof window !== "undefined" ? window.location.origin : undefined;
    const { error } = await supabase.auth.resetPasswordForEmail(
      email,
      redirectTo ? { redirectTo } : undefined,
    );
    if (error) throw error;
  }, []);

  const updatePassword = useCallback(async (password) => {
    if (!supabase) throw new Error("Authentication is not configured.");
    const { data, error } = await supabase.auth.updateUser({ password });
    if (error) throw error;
    return data;
  }, []);

  const signOut = useCallback(async () => {
    setAuthError("");
    setAuthNotice("");
    if (!supabase) {
      setSession(null);
      return;
    }
    await supabase.auth.signOut();
    setSession(null);
    setAuthMode("login");
  }, []);

  const completeRecovery = useCallback(() => {
    setAuthMode("login");
    setAuthNotice("Password updated.");
    setAuthError("");
  }, []);

  const value = useMemo(
    () => ({
      isConfigured: isSupabaseConfigured,
      configError: supabaseConfigError,
      session,
      user: session?.user ?? null,
      loading,
      authMode,
      authError,
      authNotice,
      clearMessages: () => {
        setAuthError("");
        setAuthNotice("");
      },
      signIn,
      signUp,
      resendConfirmation,
      requestPasswordReset,
      updatePassword,
      signOut,
      completeRecovery,
    }),
    [
      session,
      loading,
      authMode,
      authError,
      authNotice,
      signIn,
      signUp,
      resendConfirmation,
      requestPasswordReset,
      updatePassword,
      signOut,
      completeRecovery,
    ],
  );

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    throw new Error("useAuth must be used inside an AuthProvider");
  }
  return ctx;
}
