import React, { useState, useEffect, useRef } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { AdminLocaleProvider, useAdminLocale } from "../lib/admin-locale";
import { createAdminQueryClient } from "../lib/query-keys";
import { RouteErrorBoundary } from "../components/common/RouteErrorBoundary";
import { useAuth } from "../hooks/useAuth";
import { LoginPage } from "../components/LoginPage";
import { AdminShell } from "../components/AdminShell";
import { SetupWizard } from "../features/setup/SetupWizard";
import { fetchSetupStatus } from "../features/setup/lib";

const queryClient = createAdminQueryClient();

type SetupState = "loading" | "uninstalled" | "installed" | "error";

const AppContent: React.FC = () => {
  const [setupState, setSetupState] = useState<SetupState>("loading");
  const [setupRetry, setSetupRetry] = useState(0);
  const { user, isLoading, isAuthenticated, login, logout, can } = useAuth({
    enabled: setupState === "installed",
  });
  const { setUserId } = useAdminLocale();
  const [currentPath, setCurrentPath] = useState(window.location.pathname);
  const currentPathRef = useRef(currentPath);
  useEffect(() => {
    currentPathRef.current = currentPath;
  }, [currentPath]);

  useEffect(() => {
    setUserId(user?.id ?? null);
  }, [user?.id, setUserId]);

  useEffect(() => {
    const onPopState = () => {
      const destination = window.location.pathname;
      if (destination === currentPathRef.current) return;
      const request = new CustomEvent("vibress:before-settings-navigation", {
        cancelable: true,
        detail: { path: destination },
      });
      if (!window.dispatchEvent(request)) {
        // Restore the current page while the user chooses whether to discard edits.
        window.history.pushState({}, "", currentPathRef.current);
        return;
      }
      setCurrentPath(destination);
    };
    const onConfirmed = (event: Event) => {
      const destination = (event as CustomEvent<{ path: string }>).detail?.path;
      if (typeof destination !== "string" || !destination.startsWith("/admin"))
        return;
      window.history.pushState({}, "", destination);
      setCurrentPath(destination);
    };
    window.addEventListener("popstate", onPopState);
    window.addEventListener(
      "vibress:confirmed-settings-navigation",
      onConfirmed,
    );
    return () => {
      window.removeEventListener("popstate", onPopState);
      window.removeEventListener(
        "vibress:confirmed-settings-navigation",
        onConfirmed,
      );
    };
  }, []);

  useEffect(() => {
    let cancelled = false;
    fetchSetupStatus()
      .then((status) => {
        if (!cancelled)
          setSetupState(status.installed ? "installed" : "uninstalled");
      })
      .catch(() => {
        if (!cancelled) setSetupState("error");
      });
    return () => {
      cancelled = true;
    };
  }, [setupRetry]);

  const navigate = (path: string) => {
    if (path !== window.location.pathname) {
      const request = new CustomEvent("vibress:before-settings-navigation", {
        cancelable: true,
        detail: { path },
      });
      if (!window.dispatchEvent(request)) return;
    }
    window.history.pushState({}, "", path);
    setCurrentPath(path);
  };

  // Installation-state gate runs BEFORE the authentication gate.
  if (setupState === "loading") {
    return (
      <div
        style={{
          display: "flex",
          justifyContent: "center",
          alignItems: "center",
          minHeight: "100vh",
          fontFamily: "sans-serif",
        }}
      >
        <div>Loading…</div>
      </div>
    );
  }

  if (setupState === "error") {
    return (
      <div
        style={{
          display: "flex",
          justifyContent: "center",
          alignItems: "center",
          minHeight: "100vh",
          fontFamily: "sans-serif",
        }}
      >
        <div style={{ textAlign: "center" }}>
          <p style={{ fontSize: 14, marginBottom: 12 }}>
            Can't reach the Vibress API. Is it running?
          </p>
          <button
            type="button"
            onClick={() => setSetupRetry((n) => n + 1)}
            style={{
              padding: "8px 16px",
              borderRadius: 8,
              border: "1px solid #888",
              cursor: "pointer",
              background: "transparent",
            }}
          >
            Retry
          </button>
        </div>
      </div>
    );
  }

  // Fresh instance: show the first-run wizard regardless of auth state.
  if (setupState === "uninstalled") {
    if (currentPath !== "/admin/setup" && currentPath !== "/admin/setup/") {
      window.history.replaceState({}, "", "/admin/setup");
    }
    return (
      <SetupWizard
        onComplete={async () => {
          // The server set the staff session cookie; refetch auth state so the
          // owner enters Admin without a manual sign-in.
          setSetupState("installed");
          await queryClient.invalidateQueries({ queryKey: ["auth"] });
          navigate("/admin");
        }}
      />
    );
  }

  // Installed instance: normal authentication flow.
  if (isLoading) {
    return (
      <div
        style={{
          display: "flex",
          justifyContent: "center",
          alignItems: "center",
          minHeight: "100vh",
          fontFamily: "sans-serif",
        }}
      >
        <div>Loading auth status...</div>
      </div>
    );
  }

  if (!isAuthenticated) {
    if (currentPath !== "/admin/login" && currentPath !== "/admin/login/") {
      window.history.replaceState({}, "", "/admin/login");
    }
    return (
      <LoginPage
        loginFn={async (email, password) => {
          await login(email, password);
        }}
        onLoginSuccess={() => navigate("/admin")}
      />
    );
  }

  // If authenticated and on /admin/login or the setup route, redirect to /admin
  const effectivePath =
    currentPath === "/admin/login" ||
    currentPath === "/admin/login/" ||
    currentPath === "/admin/setup" ||
    currentPath === "/admin/setup/"
      ? "/admin"
      : currentPath;

  if (effectivePath !== currentPath) {
    window.history.replaceState({}, "", effectivePath);
  }

  return (
    <AdminShell
      user={user!}
      currentPath={effectivePath}
      onNavigate={navigate}
      onLogout={async () => {
        await logout();
        navigate("/admin/login");
      }}
      can={can}
    />
  );
};

export const App: React.FC = () => {
  return (
    <QueryClientProvider client={queryClient}>
      <AdminLocaleProvider>
        <RouteErrorBoundary fallbackTitle="Vibress Admin Application Error">
          <AppContent />
        </RouteErrorBoundary>
      </AdminLocaleProvider>
    </QueryClientProvider>
  );
};
