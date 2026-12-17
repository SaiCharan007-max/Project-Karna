import { createClient } from "@supabase/supabase-js";

let cachedClient = null;

export const getSupabaseClient = () => {
    if (cachedClient) {
        return cachedClient;
    }

    const supabaseUrl = process.env.SUPABASE_URL?.trim();
    const supabaseKey = (
        process.env.SUPABASE_PUBLISHABLE_KEY ||
        process.env.SUPABASE_ANON_KEY ||
        ""
    ).trim();

    if (!supabaseUrl || !supabaseKey) {
        throw new Error(
            "SUPABASE_URL and SUPABASE_PUBLISHABLE_KEY environment variables are required",
        );
    }

    let parsedProtocol = "";
    try {
        parsedProtocol = new URL(supabaseUrl).protocol;
    } catch {
        parsedProtocol = "";
    }
    if (parsedProtocol !== "http:" && parsedProtocol !== "https:") {
        throw new Error(
            "SUPABASE_URL must be a valid HTTP or HTTPS URL (for example, https://<your-project-ref>.supabase.co)",
        );
    }

    cachedClient = createClient(supabaseUrl, supabaseKey, {
        auth: {
            persistSession: false,
            autoRefreshToken: false,
            detectSessionInUrl: false,
        },
    });

    return cachedClient;
};
