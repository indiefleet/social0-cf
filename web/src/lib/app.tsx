import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from "react";
import { Navigate, Outlet, useLocation } from "react-router-dom";
import type { Bootstrap } from "../../../src/shared/api";
import { api } from "./api";
import { ErrorBox, Spinner } from "../components/ui";

type Ctx = { boot: Bootstrap; reload: () => Promise<void>; setupDone: boolean };
const AppCtx = createContext<Ctx | null>(null);
export const useApp = () => {
  const c = useContext(AppCtx);
  if (!c) throw new Error("useApp outside AuthGate");
  return c;
};

/** Checks the session, loads bootstrap, and redirects to /login when signed out. */
export function AuthGate({ children }: { children?: ReactNode }) {
  const [authed, setAuthed] = useState<boolean | null>(null);
  const [boot, setBoot] = useState<Bootstrap | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const loc = useLocation();

  const load = useCallback(async () => {
    try {
      setBoot(await api<Bootstrap>("GET", "/api/bootstrap"));
      setErr(null);
    } catch (e) {
      setErr(e instanceof Error ? e.message : "Could not load");
    }
  }, []);

  useEffect(() => {
    api<{ authed: boolean }>("GET", "/api/session")
      .then((s) => { setAuthed(s.authed); if (s.authed) load(); })
      .catch((e) => { setErr(e.message); setAuthed(true); });
    const out = () => setAuthed(false);
    window.addEventListener("s0:unauthed", out);
    return () => window.removeEventListener("s0:unauthed", out);
  }, [load]);

  if (authed === false) return <Navigate to="/login" replace state={{ from: loc.pathname + loc.search }} />;
  if (err && !boot) return <div className="mx-auto max-w-md p-6"><ErrorBox message={err} onRetry={() => { setErr(null); load(); }} /></div>;
  if (!boot) return <Spinner />;
  const setupDone = boot.setup.platformsConnected > 0 && boot.setup.postScheduled;
  return <AppCtx.Provider value={{ boot, reload: load, setupDone }}>{children ?? <Outlet />}</AppCtx.Provider>;
}

export const fmtTime = (ms: number, tz: string) =>
  new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: tz }).format(ms);

/** Epoch ms <-> "YYYY-MM-DDTHH:mm" wall clock in tz (for datetime-local). Shared with the Worker's /v1 parsing. */
export { toDateTimeLocal as toLocalInput, fromDateTimeLocal as fromLocalInput } from "../../../src/shared/time";
