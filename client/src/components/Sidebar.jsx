import karnaLogo from "../assets/karna-logo.png";
import { formatBytes } from "../lib/formatters.js";
import { Icon } from "./Icons.jsx";

const NAV_ITEMS = [
  { id: "overview", label: "Overview", icon: "overview" },
  { id: "files", label: "My Files", icon: "files" },
  { id: "uploads", label: "Uploads", icon: "upload" },
  { id: "settings", label: "Settings", icon: "settings" },
];

export function Sidebar({
  activePage,
  onSelectPage,
  onTriggerUpload,
  storageUsage,
  activeQueueCount,
  collapsed,
  onToggleCollapse,
  mobileOpen,
  onCloseMobile,
}) {
  const completedFiles = storageUsage?.completedFiles || 0;
  const activeUploads = Math.max(activeQueueCount || 0, storageUsage?.activeUploads || 0);

  const handleNavClick = (id) => {
    onSelectPage(id);
    onCloseMobile?.();
  };

  return (
    <>
      {mobileOpen && (
        <div
          className="sidebar-backdrop"
          onClick={onCloseMobile}
          aria-hidden="true"
        />
      )}

      <aside
        className={`sidebar ${collapsed ? "is-collapsed" : ""} ${mobileOpen ? "is-mobile-open" : ""}`}
        aria-label="Primary navigation"
      >
        <div className="sidebar-top">
          <div className="sidebar-brand">
            <img src={karnaLogo} alt="Karna logo" className="brand-logo" />
            {!collapsed && (
              <div className="brand-copy">
                <span className="brand-name">Karna</span>
                <span className="brand-sub">Vault &amp; Storage</span>
              </div>
            )}
          </div>

          <button
            type="button"
            className="sidebar-collapse-btn"
            onClick={onToggleCollapse}
            aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            title={collapsed ? "Expand sidebar" : "Collapse sidebar"}
          >
            <Icon name={collapsed ? "chevronRight" : "chevronLeft"} size={15} />
          </button>

          <button
            type="button"
            className="sidebar-mobile-close"
            onClick={onCloseMobile}
            aria-label="Close navigation"
          >
            <Icon name="close" size={16} />
          </button>
        </div>

        <button
          type="button"
          className="primary-upload-btn"
          onClick={() => {
            onTriggerUpload();
            onCloseMobile?.();
          }}
          title="Upload files"
        >
          <Icon name="plus" size={16} />
          {!collapsed && <span>Upload Files</span>}
        </button>

        <div className="sidebar-group">
          {!collapsed && <span className="sidebar-label">Workspace</span>}
          <nav className="sidebar-nav">
            {NAV_ITEMS.map((item) => {
              const badge = item.id === "uploads" && activeUploads > 0 ? activeUploads : 0;
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`nav-item ${activePage === item.id ? "is-active" : ""}`}
                  onClick={() => handleNavClick(item.id)}
                  title={collapsed ? item.label : undefined}
                >
                  <Icon name={item.icon} size={16} />
                  {!collapsed && <span className="nav-label">{item.label}</span>}
                  {!collapsed && badge > 0 && <span className="nav-badge is-accent">{badge}</span>}
                </button>
              );
            })}
          </nav>
        </div>

        {!collapsed && (
          <div className="storage-card" aria-label="Storage usage">
            <div className="storage-header">
              <Icon name="database" size={14} />
              <span>Vault Capacity</span>
            </div>
            <div className="storage-value">{formatBytes(storageUsage?.usedBytes || 0)}</div>
            <div className="storage-meter" aria-hidden="true">
              <div
                className="storage-meter-fill"
                style={{
                  width: `${
                    storageUsage?.usedBytes > 0
                      ? Math.max(
                          6,
                          Math.min(100, Math.round((storageUsage.usedBytes / (25 * 1024 ** 3)) * 100)),
                        )
                      : 0
                  }%`,
                }}
              />
            </div>
            <p className="storage-meta">
              <span>
                {completedFiles} {completedFiles === 1 ? "verified file" : "verified files"}
              </span>
              {storageUsage?.failedUploads > 0 && (
                <span className="storage-warning"> · {storageUsage.failedUploads} failed</span>
              )}
            </p>
          </div>
        )}
      </aside>
    </>
  );
}
