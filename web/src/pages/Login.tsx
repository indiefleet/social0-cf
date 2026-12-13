import { useState, type FormEvent } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { api } from "../lib/api";
import { Wordmark } from "../components/Shell";
import { Field, button, card, cx, inputCls } from "../components/ui";

export default function Login() {
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const nav = useNavigate();
  const from = (useLocation().state as { from?: string } | null)?.from ?? "/";

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    try {
      await api("POST", "/api/login", { password });
      nav(from.startsWith("/login") ? "/" : from, { replace: true });
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Sign in failed");
      setBusy(false);
    }
  }

  return (
    <main className="flex min-h-dvh items-center justify-center px-4 py-10">
      <form onSubmit={submit} className={cx(card, "flex w-full max-w-sm flex-col gap-5 p-6")}>
        <Wordmark />
        <div>
          <h1 className="dash-page-title">Sign in</h1>
          <p className="dash-page-subtitle">Use the ADMIN_PASSWORD you set when you deployed.</p>
        </div>
        <Field label="Password">
          <input type="password" name="password" autoComplete="current-password" autoFocus required value={password}
            onChange={(e) => setPassword(e.target.value)} className={inputCls} aria-invalid={!!err} aria-describedby={err ? "login-err" : undefined} />
        </Field>
        {err ? <p id="login-err" role="alert" className="text-sm text-danger">{err}</p> : null}
        <button type="submit" disabled={busy || !password} className={button("primary")}>{busy ? "Signing in…" : "Sign in"}</button>
      </form>
    </main>
  );
}
