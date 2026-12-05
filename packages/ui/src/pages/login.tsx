// SPDX-License-Identifier: AGPL-3.0-or-later
import { useState } from "preact/hooks";
import { api, ApiError } from "../api";
import { Button } from "../components";

export function LoginPage({ onLogin }: { onLogin(): Promise<void> }) {
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: Event) => {
    e.preventDefault();
    if (!token.trim()) { setError("Enter the admin token."); return; }
    setBusy(true); setError(null);
    try { await api.login(token.trim()); await onLogin(); }
    catch (err) { setError(err instanceof ApiError ? err.message : "Could not reach the server."); }
    finally { setBusy(false); }
  };
  return (
    <main class="login">
      <form class="card login-card" onSubmit={submit}>
        <div class="logo big"><svg viewBox="0 0 24 24" width="32" height="32" aria-hidden="true"><circle cx="12" cy="12" r="9" fill="none" stroke="currentColor" stroke-width="2" /><path d="M12 7v5l3 2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" /></svg><span>cronlatch</span></div>
        <h1>Sign in</h1>
        <p class="muted">Paste the admin token you set when you deployed (the <code>ADMIN_TOKEN</code> secret).</p>
        <div class={`field ${error ? "has-error" : ""}`}>
          <label for="token">Admin token</label>
          <input id="token" type="password" autoComplete="current-password" autoFocus value={token} onInput={(e) => setToken(e.currentTarget.value)} />
          {error ? <div class="field-error" role="alert">{error}</div> : null}
        </div>
        <Button type="submit" variant="primary" busy={busy} class="wide">Sign in</Button>
        <p class="hint">Lost it? Run <code>npx cronlatch doctor</code> or set a new one with <code>cf workers secrets update ADMIN_TOKEN --worker cronlatch</code>.</p>
      </form>
    </main>
  );
}
