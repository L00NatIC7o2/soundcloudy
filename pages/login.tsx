import { useRouter } from "next/router";
import { useEffect, useState } from "react";
import { getClientApiBase } from "../src/lib/runtimeConfig";

export default function Login() {
  const router = useRouter();
  const [error, setError] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [showSplash, setShowSplash] = useState(false);
  const [authenticated, setAuthenticated] = useState(false);

  useEffect(() => {
    try {
      const seen = window.localStorage.getItem("archive_splash_seen");
      if (!seen) {
        setShowSplash(true);
        window.localStorage.setItem("archive_splash_seen", "1");
        const timer = window.setTimeout(() => setShowSplash(false), 3200);
        return () => window.clearTimeout(timer);
      }
    } catch {
      // ignore storage errors
    }
  }, []);

  const handleLogin = async () => {
    if (connecting) return;

    const electronApi = (window as any)?.electronAPI;
    const isElectron = Boolean(electronApi?.openSoundCloudLogin);
    const apiBase = getClientApiBase(window.location.origin);

    if (isElectron) {
      setError(null);
      setConnecting(true);
      try {
        const bridgeResponse = await fetch(`/api/auth/bridge`, {
          method: "POST",
        });
        if (!bridgeResponse.ok) {
          throw new Error("Failed to start Electron login");
        }

        const bridgeData = await bridgeResponse.json();
        const connectCode = bridgeData.connect_code;
        if (!connectCode) {
          throw new Error("Missing connect code");
        }

        const loginUrl = `${apiBase}/api/auth/start?connect_code=${encodeURIComponent(connectCode)}`;
        await electronApi.openSoundCloudLogin(loginUrl);

        let completed = false;
        for (let attempt = 0; attempt < 90; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 2000));
          const completionResponse = await fetch(
            `/api/auth/complete?connect_code=${encodeURIComponent(connectCode)}`,
          );

          if (completionResponse.status === 202) {
            continue;
          }

          if (!completionResponse.ok) {
            const body = await completionResponse.json().catch(() => null);
            throw new Error(body?.error || "Electron login failed");
          }

          const completionBody = await completionResponse.json();
          const consumeResponse = await fetch(`/api/auth/consume`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(completionBody.tokens || {}),
          });

          if (!consumeResponse.ok) {
            const body = await consumeResponse.json().catch(() => null);
            throw new Error(body?.error || "Failed to import SoundCloud session");
          }

          await electronApi.closeSoundCloudLogin?.();
          setAuthenticated(true);
          window.setTimeout(() => {
            window.location.href = "/";
          }, 950);
          completed = true;
          break;
        }

        if (!completed) {
          throw new Error("Timed out waiting for SoundCloud login");
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : "Failed to log in");
        setConnecting(false);
      }
      return;
    }

    const loginUrl = `${apiBase}/api/auth/login`;
    window.location.href = loginUrl;
  };

  useEffect(() => {
    const errorParam = router.query.error;
    if (errorParam) {
      setError(typeof errorParam === "string" ? errorParam : "Unknown error");
    }
  }, [router.query]);

  return (
    <div className="login-page">
      {authenticated && (
        <div className="login-auth-overlay" role="status" aria-live="polite">
          <div className="login-auth-inner">
            <span className="login-auth-label">AUTHENTICATED</span>
            <div className="login-auth-bar">
              <div className="login-auth-bar-fill" />
            </div>
            <span className="login-auth-sub">LOADING PLAYER</span>
          </div>
        </div>
      )}
      {showSplash && (
        <div
          className="login-splash"
          onClick={() => setShowSplash(false)}
          role="presentation"
        >
          <div className="login-splash-inner">
            <span className="login-splash-mark" aria-hidden="true" />
            <span className="login-splash-label">INITIALIZING</span>
          </div>
        </div>
      )}
      <div className="login-card">
        <h1 className="login-title">Sign In</h1>
        {error && <div className="login-error">Error: {error}</div>}
        <button
          className="login-button-glass"
          onClick={handleLogin}
          disabled={connecting}
        >
          {connecting ? "Connecting..." : "Login with SoundCloud"}
        </button>
      </div>
    </div>
  );
}
