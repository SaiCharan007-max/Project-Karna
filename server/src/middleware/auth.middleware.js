import { getSupabaseClient } from "../config/supabase.js";

const UUID_PATTERN =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const extractBearerToken = (authHeader) => {
    if (typeof authHeader !== "string") return null;
    const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
    return match ? match[1] : null;
};

export const createRequireAuth = (getClient = getSupabaseClient) => {
    return async (req, res, next) => {
        const token = extractBearerToken(req.headers.authorization);
        if (!token) {
            return res.status(401).json({
                success: false,
                message: "Authentication required",
            });
        }

        try {
            const supabase = getClient();
            const { data, error } = await supabase.auth.getUser(token);

            if (
                error &&
                (error.name === "AuthRetryableFetchError" ||
                    (typeof error.status === "number" && error.status >= 500))
            ) {
                console.error("Supabase auth service unavailable:", error.message);
                return res.status(500).json({
                    success: false,
                    message: "Authentication service error",
                });
            }

            if (error || !data?.user?.id || !UUID_PATTERN.test(data.user.id)) {
                return res.status(401).json({
                    success: false,
                    message: "Invalid or expired token",
                });
            }

            req.user = {
                id: data.user.id,
                email: data.user.email ?? null,
            };

            return next();
        } catch (error) {
            console.error("Unexpected authentication error:", error.message);
            return res.status(500).json({
                success: false,
                message: "Internal server error",
            });
        }
    };
};

const requireAuth = createRequireAuth();

export default requireAuth;
