import karnaLogo from "../assets/karna-logo.png";
import { formatBytes } from "../lib/formatters.js";
import { Icon } from "./Icons.jsx";

export function Sidebar({
  activeSection,
  onSelectSection,
  onTriggerUpload,
  storageUsage,
  activeQueueCount,
  onToggleTransfers,
}) {
  const navItems = [
    { id: "my-files", label: "My Files", icon: "files" },
    { id: "recent", label: "Recent Files", icon: "clock" },
    {
      id: "active",
      label: "In Progress",
      icon: "activity",
      badge: storageUsage?.activeUploads || 0,
    },
  ];

  const completedFiles = storageUsage?.completedFiles || 0;
  const missingFiles = storageUsage?.missingFiles || 0;

  return (
    <aside className="sidebar" aria-label="Primary navigation">
      <div className="sidebar-brand">
        <img src={karnaLogo} alt="Karna logo" className="brand-logo" />
        <div className="brand-copy">
          <span className="brand-name">Karna</span>
          <span className="brand-sub">Vault &amp; Storage</span>
        </div>
      </div>

      <button type="button" className="primary-upload-btn" onClick={onTriggerUpload}>
        <Icon name="plus" size={16} />
        <span>Upload Files</span>
      </button>

      <div className="sidebar-group">
        <span className="sidebar-label">Library</span>
        <nav className="sidebar-nav">
          {navItems.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`nav-item ${activeSection === item.id ? "is-active" : ""}`}
              onClick={() => onSelectSection(item.id)}
            >
              <Icon name={item.icon} size={16} />
              <span className="nav-label">{item.label}</span>
              {item.badge > 0 && <span className="nav-badge">{item.badge}</span>}
            </button>
          ))}

          {activeQueueCount > 0 && (
            <button type="button" className="nav-item" onClick={onToggleTransfers}>
              <Icon name="upload" size={16} />
              <span className="nav-label">Transfer Queue</span>
              <span className="nav-badge is-accent">{activeQueueCount}</span>
            </button>
          )}
        </nav>
      </div>

      <div className="storage-card" aria-label="Storage usage">
        <div className="storage-header">
          <Icon name="database" size={14} />
          <span>Storage Usage</span>
        </div>
        <div className="storage-value">{formatBytes(storageUsage?.usedBytes || 0)}</div>
        <div className="storage-rule" aria-hidden="true" />
        <p className="storage-meta">
          <span>
            {completedFiles} {completedFiles === 1 ? "stored file" : "stored files"}
          </span>
          {missingFiles > 0 && (
            <span className="storage-warning"> · {missingFiles} missing</span>
          )}
        </p>
      </div>
    </aside>
  );
}
