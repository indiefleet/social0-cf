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

/** Epoch ms -> "YYYY-MM-DDTHH:mm" wall-clock in tz (for datetime-local). */
export function toLocalInput(ms: number, tz: string) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
      .formatToParts(ms).map((x) => [x.type, x.value]),
  );
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`;
}

/** "YYYY-MM-DDTHH:mm" wall-clock in tz -> epoch ms. */
export function fromLocalInput(v: string, tz: string) {
  const asUtc = Date.parse(v + ":00Z");
  // Offset of tz at that instant; one correction pass handles DST edges well enough.
  const off = (t: number) => Date.parse(toLocalInput(t, tz) + ":00Z") - t;
  let t = asUtc - off(asUtc);
  t = asUtc - off(t);
  return t;
}
