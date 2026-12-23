import { useEffect, useRef, useState } from "react";
import { Icon } from "./Icons.jsx";
import { ThemeToggle } from "./ThemeToggle.jsx";

export function TopBar({
  title,
  subtitle,
  userEmail,
  emailConfirmed,
  activeQueueCount,
  onOpenMobileMenu,
  onTriggerUpload,
  onOpenUploads,
  onOpenSettings,
  onSignOut,
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef(null);

  useEffect(() => {
    if (!menuOpen) return undefined;
    const onPointerDown = (e) => {
      if (menuRef.current && !menuRef.current.contains(e.target)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (e) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

  const initial = (userEmail || "U").slice(0, 1).toUpperCase();

  return (
    <header className="topbar">
      <div className="topbar-left">
        <button
          type="button"
          className="topbar-menu-btn"
          onClick={onOpenMobileMenu}
          aria-label="Open navigation menu"
        >
          <Icon name="menu" size={18} />
        </button>
        <div className="topbar-heading">
          <h1>{title}</h1>
          {subtitle && <span className="topbar-sub">{subtitle}</span>}
        </div>
      </div>

      <div className="topbar-actions">
        {activeQueueCount > 0 && (
          <button
            type="button"
            className="topbar-pill-btn"
            onClick={onOpenUploads}
            title="View active uploads"
          >
            <span className="drawer-pulse is-live" aria-hidden="true" />
            <span>
              {activeQueueCount} {activeQueueCount === 1 ? "upload" : "uploads"}
            </span>
          </button>
        )}

        <ThemeToggle />

        <button type="button" className="btn-secondary topbar-upload-action" onClick={onTriggerUpload}>
          <Icon name="plus" size={14} />
          <span>Upload</span>
        </button>

        <div className="profile-menu-wrap" ref={menuRef}>
          <button
            type="button"
            className="profile-trigger"
            onClick={() => setMenuOpen((prev) => !prev)}
            aria-expanded={menuOpen}
            aria-haspopup="menu"
          >
            <span className="profile-avatar" aria-hidden="true">
              {initial}
            </span>
            <span className="profile-email-label">{userEmail}</span>
          </button>

          {menuOpen && (
            <div className="dropdown-menu profile-dropdown" role="menu">
              <div className="profile-dropdown-header">
                <strong title={userEmail}>{userEmail}</strong>
                <span className={`verify-pill ${emailConfirmed ? "is-verified" : ""}`}>
                  {emailConfirmed ? "Verified account" : "Unverified email"}
                </span>
              </div>
              <div className="dropdown-divider" />
              <button
                type="button"
                className="dropdown-item"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  onOpenSettings();
                }}
              >
                <Icon name="settings" size={14} />
                <span>Account Settings</span>
              </button>
              <button
                type="button"
                className="dropdown-item is-danger"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  onSignOut();
                }}
              >
                <Icon name="logout" size={14} />
                <span>Sign out</span>
              </button>
            </div>
          )}
        </div>
      </div>
    </header>
  );
}
