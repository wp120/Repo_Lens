import { useState } from "react";
import { Outlet, useNavigate } from "react-router-dom";
import { AddRepositoryModal } from "../components/AddRepositoryModal";
import { AppHeader } from "../components/AppHeader";
import { AppSidebar } from "../components/AppSidebar";
import { Icon } from "../components/Icon";
import { DEMO_RESTRICTED_MESSAGE } from "../config/demo";
import { useAuth } from "../hooks/useAuth";
import { useDashboardRepositories } from "../hooks/useDashboardRepositories";

export function AppLayout() {
  const { user, demoEnabled, signOut, isLoading } = useAuth();
  const { repositories, setRepositories, error } = useDashboardRepositories();
  const [isAddRepositoryOpen, setAddRepositoryOpen] = useState(false);
  const [isSidebarOpen, setSidebarOpen] = useState(false);
  const [demoNotice, setDemoNotice] = useState("");
  const demoRestricted = Boolean(user?.isDemo && demoEnabled);
  const navigate = useNavigate();

  function requestAddRepository() {
    if (demoRestricted) {
      setDemoNotice(DEMO_RESTRICTED_MESSAGE);
      return;
    }
    setAddRepositoryOpen(true);
  }

  async function exitDemo() {
    try {
      await signOut();
      navigate("/login", { replace: true });
    } catch {
      // AuthContext already exposes the failure message on the login page.
    }
  }

  function attachRepository(repository: (typeof repositories)[number]) {
    setRepositories((current) => {
      const existing = current.find((item) => item.id === repository.id);
      if (!existing) return [...current, repository];
      const branch = repository.branches[0];
      if (existing.branches.some((item) => item.id === branch.id)) {
        return current.map((item) =>
          item.id === repository.id
            ? {
                ...item,
                branches: item.branches.map((currentBranch) =>
                  currentBranch.id === branch.id ? branch : currentBranch,
                ),
              }
            : item,
        );
      }
      return current.map((item) =>
        item.id === repository.id
          ? { ...item, branches: [...item.branches, branch] }
          : item,
      );
    });
  }

  return (
    <div className="app-shell">
      <AppHeader onToggleSidebar={() => setSidebarOpen((open) => !open)} />
      <div className="app-body">
        <AppSidebar
          demoRestricted={demoRestricted}
          isOpen={isSidebarOpen}
          onAddRepository={requestAddRepository}
          onClose={() => setSidebarOpen(false)}
          onRepositoriesChange={setRepositories}
          repositories={repositories}
        />
        <main className="main-content">
          {demoNotice && (
            <div className="demo-notice" role="status">
              <span>{demoNotice}</span>
              <div className="demo-notice-actions">
                <button
                  disabled={isLoading}
                  onClick={() => void exitDemo()}
                  type="button"
                >
                  Exit demo and sign in
                </button>
                <button
                  aria-label="Dismiss message"
                  onClick={() => setDemoNotice("")}
                  type="button"
                >
                  <Icon name="close" />
                </button>
              </div>
            </div>
          )}
          {error && (
            <div className="data-error" role="alert">
              Repository data could not be loaded: {error}
            </div>
          )}
          <Outlet
            context={{
              repositories,
              onAddRepository: requestAddRepository,
              onRepositoriesChange: setRepositories,
            }}
          />
          <footer className="app-footer">
            <span>RepoLens · Your code, in focus.</span>
            <span>Repository intelligence for your team</span>
          </footer>
        </main>
      </div>
      {isAddRepositoryOpen && (
        <AddRepositoryModal
          onClose={() => setAddRepositoryOpen(false)}
          onRepositoryAttached={attachRepository}
        />
      )}
    </div>
  );
}
