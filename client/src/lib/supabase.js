import { createClient } from "@supabase/supabase-js";

const rawUrl = (
  import.meta.env && import.meta.env.VITE_SUPABASE_URL ? import.meta.env.VITE_SUPABASE_URL : ""
).trim();
const rawKey = (
  (import.meta.env &&
    (import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY || import.meta.env.VITE_SUPABASE_ANON_KEY)) ||
  ""
).trim();

function validateSupabaseUrl(url) {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return url;
    }
    return null;
  } catch {
    return null;
  }
}

const validUrl = validateSupabaseUrl(rawUrl);

export const supabaseConfigError = !rawUrl
  ? "VITE_SUPABASE_URL is missing in client/.env."
  : !validUrl
    ? "VITE_SUPABASE_URL in client/.env is not a valid https:// project URL (for example, https://<your-project-ref>.supabase.co)."
    : !rawKey
      ? "VITE_SUPABASE_PUBLISHABLE_KEY is missing in client/.env (Vite requires the VITE_ prefix; SUPABASE_PUBLISHABLE_KEY alone is not exposed to the browser)."
      : "";

export const isSupabaseConfigured = Boolean(validUrl && rawKey);

export const supabase = isSupabaseConfigured
  ? createClient(validUrl, rawKey, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true,
      },
    })
  : null;
