import { useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useAuth } from "../hooks/useAuth";
import { Icon } from "./Icon";

export function AppHeader({
  onToggleSidebar,
}: {
  onToggleSidebar: () => void;
}) {
  const { user, signOut, isLoading, demoEnabled } = useAuth();
  const [menuOpen, setMenuOpen] = useState(false);
  const [message, setMessage] = useState("");
  const menuRef = useRef<HTMLDivElement>(null);
  const navigate = useNavigate();
  const isDemo = Boolean(user?.isDemo && demoEnabled);

  useEffect(() => {
    if (!menuOpen) return;

    function handlePointerDown(event: PointerEvent) {
      if (!menuRef.current?.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") setMenuOpen(false);
    }

    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [menuOpen]);

  async function handleLogout() {
    try {
      await signOut();
      navigate("/login");
    } catch (reason) {
      setMessage(
        reason instanceof Error ? reason.message : "Could not sign out.",
      );
    }
  }

  return (
    <header className="app-header">
      <button
        aria-label="Open navigation"
        className="icon-button mobile-menu-button"
        onClick={onToggleSidebar}
        type="button"
      >
        <Icon name="menu" />
      </button>
      <a
        className="app-brand"
        href="/dashboard"
        aria-label="RepoLens dashboard"
      >
        <span className="app-brand-mark">
          <Icon name="code" />
        </span>
        <span>RepoLens</span>
      </a>
      <div className="header-spacer" />
      <div className="github-connection">
        <Link
          className="text-button connect-button"
          title="Manage GitHub connection"
          to="/settings"
        >
          <Icon name="github" />
          GitHub
        </Link>
      </div>
      {isDemo && <span className="demo-badge">Demo</span>}
      <div className="account-wrap" ref={menuRef}>
        <button
          aria-expanded={menuOpen}
          aria-haspopup="menu"
          className="account-button"
          onClick={() => setMenuOpen((open) => !open)}
          type="button"
        >
          <span className="avatar">{user?.name.slice(0, 1) ?? "U"}</span>
          <span className="account-name">{user?.name ?? "Account"}</span>
          <Icon name="chevron" />
        </button>
        {menuOpen && (
          <div className="account-menu" role="menu">
            <div className="account-menu-user">
              <strong>{user?.name}</strong>
              <span>{user?.email}</span>
            </div>
            {message && <p className="menu-error">{message}</p>}
            <button
              disabled={isLoading}
              onClick={handleLogout}
              role="menuitem"
              type="button"
            >
              {isLoading
                ? isDemo
                  ? "Exiting demo…"
                  : "Signing out…"
                : isDemo
                  ? "Exit demo"
                  : "Sign out"}
            </button>
          </div>
        )}
      </div>
      {message && !menuOpen && (
        <div className="header-notice" role="status">
          {message}
          <button
            aria-label="Dismiss message"
            onClick={() => setMessage("")}
            type="button"
          >
            <Icon name="close" />
          </button>
        </div>
      )}
    </header>
  );
}
