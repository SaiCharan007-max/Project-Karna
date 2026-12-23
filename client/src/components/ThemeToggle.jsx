import { useTheme } from "../context/ThemeContext.jsx";
import { Icon } from "./Icons.jsx";

export function ThemeToggle({ variant = "pill" }) {
  const { theme, setTheme, toggleTheme } = useTheme();
  const isDark = theme === "dark";

  if (variant === "segmented") {
    return (
      <div className="mode-toggle theme-segmented" role="group" aria-label="Appearance theme">
        <button
          type="button"
          className={!isDark ? "is-active" : ""}
          onClick={() => setTheme("light")}
          aria-pressed={!isDark}
        >
          <Icon name="sun" size={13} />
          <span>Light</span>
        </button>
        <button
          type="button"
          className={isDark ? "is-active" : ""}
          onClick={() => setTheme("dark")}
          aria-pressed={isDark}
        >
          <Icon name="moon" size={13} />
          <span>Dark</span>
        </button>
      </div>
    );
  }

  return (
    <button
      type="button"
      className="theme-toggle-btn"
      onClick={toggleTheme}
      aria-label={isDark ? "Switch to light mode" : "Switch to dark mode"}
      title={isDark ? "Switch to light mode" : "Switch to dark mode"}
    >
      <span className="theme-toggle-track" aria-hidden="true">
        <Icon name={isDark ? "sun" : "moon"} size={14} />
      </span>
      <span className="theme-toggle-label">{isDark ? "Light" : "Dark"}</span>
    </button>
  );
}
