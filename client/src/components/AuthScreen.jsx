import { useEffect, useState } from "react";
import karnaLogo from "../assets/karna-logo.png";
import { useAuth } from "../context/AuthContext.jsx";
import { Icon } from "./Icons.jsx";
import { ThemeToggle } from "./ThemeToggle.jsx";

const MODE_COPY = {
  login: {
    title: "Sign in to Karna",
    subtitle: "Access your vault, resumable transfers, and verified files.",
    submitLabel: "Sign in",
  },
  signup: {
    title: "Create your Karna account",
    subtitle: "Your uploads and files are scoped privately to your account.",
    submitLabel: "Create account",
  },
  "verify-pending": {
    title: "Verify your email address",
    subtitle: "Confirm your inbox to activate your Karna account before signing in.",
    submitLabel: "Resend verification email",
  },
  forgot: {
    title: "Reset your password",
    subtitle: "Enter your account email and we will send a password reset link.",
    submitLabel: "Send reset link",
  },
  recovery: {
    title: "Choose a new password",
    subtitle: "Enter a new password to complete your account recovery.",
    submitLabel: "Update password",
  },
};

function PasswordField({
  label,
  value,
  onChange,
  autoComplete,
  placeholder,
  disabled,
  visible,
  onToggleVisible,
}) {
  return (
    <label className="auth-field">
      <span>{label}</span>
      <div className="password-input-wrap">
        <input
          type={visible ? "text" : "password"}
          autoComplete={autoComplete}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          required
          minLength={6}
          disabled={disabled}
        />
        <button
          type="button"
          className="password-toggle-btn"
          onClick={onToggleVisible}
          aria-label={visible ? `Hide ${label.toLowerCase()}` : `Show ${label.toLowerCase()}`}
          title={visible ? "Hide password" : "Show password"}
          disabled={disabled}
        >
          <Icon name={visible ? "eyeOff" : "eye"} size={15} />
        </button>
      </div>
    </label>
  );
}

export function AuthScreen() {
  const {
    isConfigured,
    configError,
    authMode,
    authError,
    authNotice,
    clearMessages,
    signIn,
    signUp,
    resendConfirmation,
    requestPasswordReset,
    updatePassword,
    completeRecovery,
  } = useAuth();

  const [mode, setMode] = useState(authMode || "login");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);
  const [pendingConfirmEmail, setPendingConfirmEmail] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(authError || "");
  const [info, setInfo] = useState(authNotice || "");

  useEffect(() => {
    setMode(authMode || "login");
  }, [authMode]);

  useEffect(() => {
    if (authError) setError(authError);
  }, [authError]);

  useEffect(() => {
    if (authNotice) setInfo(authNotice);
  }, [authNotice]);

  const switchMode = (nextMode) => {
    setMode(nextMode);
    setError("");
    setInfo("");
    clearMessages();
    setPassword("");
    setConfirmPassword("");
    setShowPassword(false);
    setShowConfirmPassword(false);
  };

  if (!isConfigured) {
    return (
      <div className="auth-shell">
        <div className="auth-topbar">
          <ThemeToggle />
        </div>
        <div className="auth-card">
          <div className="auth-brand">
            <img src={karnaLogo} alt="Karna logo" className="brand-logo" />
            <div className="brand-copy">
              <span className="brand-name">Karna</span>
              <span className="brand-sub">Vault &amp; Storage</span>
            </div>
          </div>
          <h1>Authentication configuration error</h1>
          <p className="auth-subtitle">{configError}</p>
          <p className="auth-subtitle">
            Restart the Vite dev server after updating <code>client/.env</code>.
          </p>
        </div>
      </div>
    );
  }

  const handleSubmit = async (e) => {
    e.preventDefault();
    setError("");
    setInfo("");

    if (mode === "verify-pending") {
      await handleResendConfirmation();
      return;
    }

    const trimmedEmail = email.trim();

    if (mode !== "recovery" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
      setError("Please enter a valid email address.");
      return;
    }

    if (mode === "login" || mode === "signup" || mode === "recovery") {
      if (password.length < 6) {
        setError("Password must be at least 6 characters.");
        return;
      }
    }

    if ((mode === "signup" || mode === "recovery") && password !== confirmPassword) {
      setError("Passwords do not match.");
      return;
    }

    setBusy(true);
    try {
      if (mode === "login") {
        await signIn({ email: trimmedEmail, password });
      } else if (mode === "signup") {
        const data = await signUp({ email: trimmedEmail, password });
        if (data?.user && Array.isArray(data.user.identities) && data.user.identities.length === 0) {
          setError(
            "An account with this email already exists. Try signing in or resetting your password.",
          );
        } else if (!data?.session) {
          setPendingConfirmEmail(trimmedEmail);
          setMode("verify-pending");
          setInfo(
            `We sent a verification link to ${trimmedEmail}. Confirm your email, then sign in.`,
          );
          setPassword("");
          setConfirmPassword("");
        }
      } else if (mode === "forgot") {
        await requestPasswordReset(trimmedEmail);
        setInfo(`If an account exists for ${trimmedEmail}, a password reset link has been sent.`);
      } else if (mode === "recovery") {
        await updatePassword(password);
        completeRecovery();
      }
    } catch (err) {
      setError(err?.message || "Authentication request failed.");
    } finally {
      setBusy(false);
    }
  };

  const handleResendConfirmation = async () => {
    const targetEmail = pendingConfirmEmail || email.trim();
    if (!targetEmail) return;
    setBusy(true);
    setError("");
    try {
      await resendConfirmation(targetEmail);
      setInfo(`Verification email re-sent to ${targetEmail}. Check your inbox and spam folder.`);
    } catch (err) {
      setError(err?.message || "Unable to resend verification email.");
    } finally {
      setBusy(false);
    }
  };

  const copy = MODE_COPY[mode] || MODE_COPY.login;

  return (
    <div className="auth-shell">
      <div className="auth-topbar">
        <ThemeToggle />
      </div>
      <div className="auth-card">
        <div className="auth-brand">
          <img src={karnaLogo} alt="Karna logo" className="brand-logo" />
          <div className="brand-copy">
            <span className="brand-name">Karna</span>
            <span className="brand-sub">Vault &amp; Storage</span>
          </div>
        </div>

        <h1>{copy.title}</h1>
        <p className="auth-subtitle">{copy.subtitle}</p>

        {error && (
          <div className="auth-alert is-error" role="alert">
            {error}
          </div>
        )}

        {info && (
          <div className="auth-alert is-info" role="status">
            <span>{info}</span>
          </div>
        )}

        <form onSubmit={handleSubmit} className="auth-form" noValidate>
          {mode !== "recovery" && mode !== "verify-pending" && (
            <label className="auth-field">
              <span>Email</span>
              <input
                type="email"
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                placeholder="you@example.com"
                required
                disabled={busy}
              />
            </label>
          )}

          {mode === "verify-pending" && (
            <div className="verify-email-box">
              <Icon name="shield" size={18} />
              <div>
                <strong>{pendingConfirmEmail || email}</strong>
                <span>Waiting for email verification</span>
              </div>
            </div>
          )}

          {(mode === "login" || mode === "signup" || mode === "recovery") && (
            <PasswordField
              label={mode === "recovery" ? "New password" : "Password"}
              value={password}
              onChange={setPassword}
              autoComplete={mode === "login" ? "current-password" : "new-password"}
              placeholder="Minimum 6 characters"
              disabled={busy}
              visible={showPassword}
              onToggleVisible={() => setShowPassword((prev) => !prev)}
            />
          )}

          {(mode === "signup" || mode === "recovery") && (
            <PasswordField
              label="Confirm password"
              value={confirmPassword}
              onChange={setConfirmPassword}
              autoComplete="new-password"
              placeholder="Re-enter your password"
              disabled={busy}
              visible={showConfirmPassword}
              onToggleVisible={() => setShowConfirmPassword((prev) => !prev)}
            />
          )}

          <button type="submit" className="primary-upload-btn auth-submit-btn" disabled={busy}>
            {busy ? "Please wait..." : copy.submitLabel}
          </button>
        </form>

        <div className="auth-links">
          {mode === "login" && (
            <>
              <button type="button" className="auth-link-btn" onClick={() => switchMode("forgot")}>
                Forgot password?
              </button>
              <button type="button" className="auth-link-btn" onClick={() => switchMode("signup")}>
                Create account
              </button>
            </>
          )}
          {mode === "signup" && (
            <button type="button" className="auth-link-btn" onClick={() => switchMode("login")}>
              Already have an account? Sign in
            </button>
          )}
          {(mode === "forgot" || mode === "verify-pending") && (
            <button type="button" className="auth-link-btn" onClick={() => switchMode("login")}>
              Back to sign in
            </button>
          )}
        </div>

        <div className="auth-trust-bar">
          <Icon name="shield" size={13} />
          <span>64 MiB Multipart · Whole-File SHA-256 Verified</span>
        </div>
      </div>
    </div>
  );
}
