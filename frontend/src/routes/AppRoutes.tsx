import { Navigate, Route, Routes } from "react-router-dom";
import { AppLayout } from "../layouts/AppLayout";
import { DashboardPage } from "../pages/DashboardPage";
import { LoginPage } from "../pages/LoginPage";
import { RegisterPage } from "../pages/RegisterPage";
import { SettingsPage } from "../pages/SettingsPage";
import { useAuth } from "../hooks/useAuth";
import { ServerWakeupScreen } from "../components/ServerWakeupScreen";
import { ProtectedRoute } from "./ProtectedRoute";

function HomeRedirect() {
  const { user, isLoading } = useAuth();
  if (isLoading) {
    return (
      <main className="route-loading">
        <span className="spinner" />
        <span>Loading RepoLens…</span>
      </main>
    );
  }
  return <Navigate to={user ? "/dashboard" : "/login"} replace />;
}

export function AppRoutes() {
  const { backendStatus, retryBackend } = useAuth();

  if (backendStatus !== "ready") {
    return (
      <ServerWakeupScreen
        unavailable={backendStatus === "unavailable"}
        onRetry={() => void retryBackend()}
      />
    );
  }

  return (
    <Routes>
      <Route path="/" element={<HomeRedirect />} />
      <Route path="/login" element={<LoginPage />} />
      <Route path="/register" element={<RegisterPage />} />
      <Route element={<ProtectedRoute />}>
        <Route element={<AppLayout />}>
          <Route path="/dashboard" element={<DashboardPage />} />
          <Route
            path="/dashboard/:branchId/:conversationId"
            element={<DashboardPage />}
          />
          <Route path="/settings" element={<SettingsPage />} />
        </Route>
      </Route>
      <Route path="*" element={<HomeRedirect />} />
    </Routes>
  );
}
