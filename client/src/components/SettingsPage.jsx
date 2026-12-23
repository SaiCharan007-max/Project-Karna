import { useState } from "react";
import { useAuth } from "../context/AuthContext.jsx";
import { formatDate } from "../lib/formatters.js";
import { Icon } from "./Icons.jsx";
import { ThemeToggle } from "./ThemeToggle.jsx";

export function SettingsPage() {
  const { user, requestPasswordReset, updatePassword, signOut } = useAuth();

  const [newPassword, setNewPassword] = useState("");
  const [confirmPassword, setConfirmPassword] = useState("");
  const [showNewPassword, setShowNewPassword] = useState(false);
  const [showConfirmPassword, setShowConfirmPassword] = useState(false);

  const [busyPassword, setBusyPassword] = useState(false);
  const [busyResetEmail, setBusyResetEmail] = useState(false);
  const [busySignOut, setBusySignOut] = useState(false);

  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  const email = user?.email || "";
  const isVerified = Boolean(user?.email_confirmed_at);

  const handlePasswordChange = async (e) => {
    e.preventDefault();
    setError("");
    setNotice("");

    if (newPassword.length < 6) {
      setError("New password must be at least 6 characters.");
      return;
    }
    if (newPassword !== confirmPassword) {
      setError("Passwords do not match.");
      return;
    }

    setBusyPassword(true);
    try {
      await updatePassword(newPassword);
      setNewPassword("");
      setConfirmPassword("");
      setNotice("Your password has been updated.");
    } catch (err) {
      setError(err?.message || "Failed to update password.");
    } finally {
      setBusyPassword(false);
    }
  };

  const handleSendResetEmail = async () => {
    if (!email) return;
    setError("");
    setNotice("");
    setBusyResetEmail(true);
    try {
      await requestPasswordReset(email);
      setNotice(`Password reset link sent to ${email}.`);
    } catch (err) {
      setError(err?.message || "Unable to send password reset email.");
    } finally {
      setBusyResetEmail(false);
    }
  };

  const handleLogout = async () => {
    setBusySignOut(true);
    try {
      await signOut();
    } finally {
      setBusySignOut(false);
    }
  };

  return (
    <div className="page-stack settings-stack">
      {error && (
        <div className="banner-error" role="alert">
          <span>{error}</span>
          <button type="button" onClick={() => setError("")}>
            Dismiss
          </button>
        </div>
      )}

      {notice && (
        <div className="banner-success" role="status">
          <span>{notice}</span>
          <button type="button" onClick={() => setNotice("")}>
            Dismiss
          </button>
        </div>
      )}

      <section className="surface-card">
        <header className="surface-card-header">
          <div>
            <h3>Account Profile</h3>
            <span>Authenticated Supabase identity tied to all your uploads and files</span>
          </div>
          <span className={`verify-pill ${isVerified ? "is-verified" : ""}`}>
            {isVerified ? "Email verified" : "Pending verification"}
          </span>
        </header>

        <dl className="settings-dl">
          <div>
            <dt>Email address</dt>
            <dd>{email || "—"}</dd>
          </div>
          <div>
            <dt>User ID (Owner UUID)</dt>
            <dd className="mono">{user?.id || "—"}</dd>
          </div>
          <div>
            <dt>Account created</dt>
            <dd>{user?.created_at ? formatDate(user.created_at) : "—"}</dd>
          </div>
          <div>
            <dt>Last sign-in</dt>
            <dd>{user?.last_sign_in_at ? formatDate(user.last_sign_in_at) : "—"}</dd>
          </div>
        </dl>
      </section>

      <section className="surface-card">
        <header className="surface-card-header">
          <div>
            <h3>Password &amp; Recovery</h3>
            <span>Update your current password or request a recovery email</span>
          </div>
        </header>

        <form onSubmit={handlePasswordChange} className="settings-form" noValidate>
          <div className="settings-form-grid">
            <label className="auth-field">
              <span>New password</span>
              <div className="password-input-wrap">
                <input
                  type={showNewPassword ? "text" : "password"}
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  placeholder="Minimum 6 characters"
                  minLength={6}
                  required
                  disabled={busyPassword}
                />
                <button
                  type="button"
                  className="password-toggle-btn"
                  onClick={() => setShowNewPassword((prev) => !prev)}
                  aria-label={showNewPassword ? "Hide new password" : "Show new password"}
                >
                  <Icon name={showNewPassword ? "eyeOff" : "eye"} size={15} />
                </button>
              </div>
            </label>

            <label className="auth-field">
              <span>Confirm new password</span>
              <div className="password-input-wrap">
                <input
                  type={showConfirmPassword ? "text" : "password"}
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="Re-enter new password"
                  minLength={6}
                  required
                  disabled={busyPassword}
                />
                <button
                  type="button"
                  className="password-toggle-btn"
                  onClick={() => setShowConfirmPassword((prev) => !prev)}
                  aria-label={
                    showConfirmPassword ? "Hide confirm password" : "Show confirm password"
                  }
                >
                  <Icon name={showConfirmPassword ? "eyeOff" : "eye"} size={15} />
                </button>
              </div>
            </label>
          </div>

          <div className="settings-actions">
            <button type="submit" className="btn-primary" disabled={busyPassword}>
              {busyPassword ? "Updating…" : "Update password"}
            </button>
            <button
              type="button"
              className="btn-secondary"
              onClick={handleSendResetEmail}
              disabled={busyResetEmail || !email}
            >
              {busyResetEmail ? "Sending…" : "Send reset link to email"}
            </button>
          </div>
        </form>
      </section>

      <section className="surface-card">
        <header className="surface-card-header">
          <div>
            <h3>Appearance</h3>
            <span>Choose between Warm Alabaster light mode and Obsidian dark mode</span>
          </div>
          <ThemeToggle variant="segmented" />
        </header>
      </section>

      <section className="surface-card">
        <header className="surface-card-header">
          <div>
            <h3>Session</h3>
            <span>Signing out clears any saved local resume state on this browser</span>
          </div>
          <button
            type="button"
            className="btn-danger"
            onClick={handleLogout}
            disabled={busySignOut}
          >
            <Icon name="logout" size={14} />
            <span>{busySignOut ? "Signing out…" : "Sign out"}</span>
          </button>
        </header>
      </section>
    </div>
  );
}
