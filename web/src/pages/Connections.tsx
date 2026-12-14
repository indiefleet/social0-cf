import { useEffect, useRef, useState, type FormEvent } from "react";
import { useSearchParams } from "react-router-dom";
import { Check, ExternalLink, TriangleAlert } from "lucide-react";
import type { AccountDTO, AppFieldDTO, PlatformInfo } from "../../../src/shared/api";
import { PLATFORM_NOTES } from "../../../src/shared/platform-notes";
import { api } from "../lib/api";
import { useApp } from "../lib/app";
import { AccountAvatar, PlatformTile } from "../components/PlatformIcon";
import { CopyField, Drawer, Field, PageHeader, StatusPill, button, cx, inputCls, useToast } from "../components/ui";

/** Codes the OAuth callback (src/routes/oauth.ts) or the platform put in ?error=; anything else is already a sentence. */
const OAUTH_ERRORS: Record<string, string> = {
  access_denied: "Access was denied or the sign-in was cancelled.",
  user_cancelled_login: "The sign-in was cancelled.",
  user_cancelled_authorize: "The sign-in was cancelled.",
  unknown_platform: "That platform isn't supported.",
  missing_app_keys: "Save your developer app keys first, then connect.",
};
const oauthErrorMessage = (code: string) => OAUTH_ERRORS[code] ?? code;

function steps(p: PlatformInfo) {
  const noApp = p.connectKind === "credentials";
  const app = noApp || p.appConfigured;
  return [app, app, p.accountCount > 0];
}

function FieldInputs({ fields, values, set }: { fields: AppFieldDTO[]; values: Record<string, string>; set: (k: string, v: string) => void }) {
  return (
    <>
      {fields.map((f) => (
        <Field key={f.key} label={f.label} help={f.help}>
          <input
            type={f.secret ? "password" : "text"} value={values[f.key] ?? ""} onChange={(e) => set(f.key, e.target.value)}
            autoComplete="off" spellCheck={false} required={!f.optional} className={cx(inputCls, "font-mono")}
          />
        </Field>
      ))}
    </>
  );
}

function Panel({ n, title, state, children }: { n: number; title: string; state: "done" | "active" | "todo"; children: React.ReactNode }) {
  return (
    <section className={cx("flex flex-col gap-3 rounded-[10px] p-3.5", state === "active" ? "border-[1.5px] border-accent" : state === "todo" ? "border border-dashed border-border" : "border border-border-subtle")}>
      <h3 className={cx("flex items-center gap-1.5 text-[13px] font-bold", state === "done" && "text-ok", state === "todo" && "text-text-subtle")}>
        {state === "done" ? <Check className="size-3.5" strokeWidth={3} aria-hidden /> : null}{n}. {title}
      </h3>
      {children}
    </section>
  );
}

function PlatformDrawer({ p, accounts, onClose }: { p: PlatformInfo; accounts: AccountDTO[]; onClose: () => void }) {
  const { reload } = useApp();
  const toast = useToast();
  const note = PLATFORM_NOTES[p.id];
  const oauth = p.connectKind === "oauth";
  const [keys, setKeys] = useState<Record<string, string>>({});
  const [cred, setCred] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [editing, setEditing] = useState(false);

  async function run(what: string, fn: () => Promise<void>) {
    setBusy(what);
    try { await fn(); } catch (e) { toast(e instanceof Error ? e.message : "Something went wrong", "error"); }
    setBusy(null);
  }
  const saveKeys = (e: FormEvent) => { e.preventDefault(); run("keys", async () => {
    await api("PUT", `/api/platforms/${p.id}/app`, { values: keys });
    setKeys({}); setEditing(false); await reload(); toast(`${p.name} keys saved.`);
  }); };
  const removeKeys = () => { if (confirm(`Remove the saved ${p.name} keys? Connected accounts will stop working.`)) run("rm", async () => {
    await api("DELETE", `/api/platforms/${p.id}/app`); await reload();
  }); };
  const connectOauth = () => run("connect", async () => {
    const r = await api<{ redirectUrl: string }>("POST", `/api/platforms/${p.id}/connect`, {});
    window.location.href = r.redirectUrl;
  });
  const connectCred = (e: FormEvent) => { e.preventDefault(); run("connect", async () => {
    await api("POST", `/api/platforms/${p.id}/connect`, { values: cred });
    setCred({}); await reload(); toast(`${p.name} account connected.`);
  }); };
  const disconnect = (a: AccountDTO) => { if (confirm(`Disconnect ${a.username ?? a.displayName ?? p.name}? Scheduled posts to it will fail.`)) run(a.id, async () => {
    await api("DELETE", `/api/accounts/${a.id}`); await reload();
  }); };

  const showKeyForm = oauth && (!p.appConfigured || editing);
  const s2: "done" | "active" | "todo" = p.appConfigured && !editing ? "done" : "active";
  const s3: "done" | "active" | "todo" = p.accountCount > 0 ? "done" : oauth && !p.appConfigured ? "todo" : "active";

  return (
    <Drawer open onClose={onClose} title={`Set up ${p.name}`} icon={<PlatformTile platform={p.id} />}>
      <Panel n={1} title="Developer app" state={oauth ? (p.appConfigured ? "done" : "active") : "done"}>
        <p className="text-[13px] text-text-muted">
          {oauth
            ? <>Create your own developer app on {p.name}. About {note.minutes} minutes.</>
            : <>No developer app needed. About {note.minutes} minutes.</>}
        </p>
        <a href={note.docsUrl} target="_blank" rel="noopener" className="inline-flex items-center gap-1 text-[13px] font-medium text-ok hover:underline">
          {p.name} guide <ExternalLink className="size-3" aria-hidden />
        </a>
      </Panel>

      {oauth ? (
        <Panel n={2} title="Paste keys" state={s2}>
          <div className="flex flex-col gap-1.5">
            <span className="text-[12.5px] font-semibold">Redirect URL (copy into {p.name})</span>
            <CopyField value={p.callbackUrl} />
          </div>
          {showKeyForm ? (
            <form onSubmit={saveKeys} className="flex flex-col gap-3">
              <FieldInputs fields={p.appFields} values={keys} set={(k, v) => setKeys({ ...keys, [k]: v })} />
              <div className="flex gap-2">
                <button type="submit" disabled={busy === "keys"} className={cx(button("primary"), "flex-1 !py-2.5")}>{busy === "keys" ? "Saving…" : "Save keys"}</button>
                {editing ? <button type="button" onClick={() => setEditing(false)} className={button("outline")}>Cancel</button> : null}
              </div>
            </form>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <StatusPill tone="ok">Keys saved</StatusPill>
              <button type="button" onClick={() => setEditing(true)} className={button("ghost")}>Replace</button>
              <button type="button" onClick={removeKeys} disabled={busy === "rm"} className={button("ghost")}>Remove</button>
            </div>
          )}
        </Panel>
      ) : null}

      <Panel n={oauth ? 3 : 2} title="Connect account" state={s3}>
        {oauth ? (
          <>
            {!p.appConfigured ? <p className="text-[13px] text-text-subtle">Save your keys first.</p> : null}
            <button type="button" disabled={!p.appConfigured || busy === "connect"} onClick={connectOauth} className={cx(button("accent"), "!py-2.5")}>
              {busy === "connect" ? "Redirecting…" : accounts.length ? `Connect another ${p.name} account` : `Connect ${p.name}`}
            </button>
          </>
        ) : (
          <form onSubmit={connectCred} className="flex flex-col gap-3">
            <FieldInputs fields={p.credentialFields} values={cred} set={(k, v) => setCred({ ...cred, [k]: v })} />
            <button type="submit" disabled={busy === "connect"} className={cx(button("accent"), "!py-2.5")}>{busy === "connect" ? "Connecting…" : "Connect Bluesky"}</button>
          </form>
        )}
        {accounts.length ? (
          <ul className="flex flex-col divide-y divide-border-subtle">
            {accounts.map((a) => (
              <li key={a.id} className="flex items-center gap-2.5 py-2">
                <AccountAvatar platform={a.platform} name={a.username ?? a.displayName ?? p.name} url={a.avatarUrl} />
                <span className="min-w-0 flex-1 text-sm">
                  <span className="block truncate font-medium">{a.displayName ?? a.username}</span>
                  {a.status === "reconnect" ? <span className="text-xs text-warning">Needs reconnecting</span> : a.username ? <span className="block truncate text-xs text-text-muted">{a.username}</span> : null}
                </span>
                <button type="button" disabled={busy === a.id} onClick={() => disconnect(a)} aria-label={`Disconnect ${a.username ?? a.displayName ?? p.name}`} className={button("danger")}>Disconnect</button>
              </li>
            ))}
          </ul>
        ) : null}
      </Panel>

      <div className="flex gap-2 rounded-[10px] border border-warning-border bg-warning-soft p-3.5 text-[13px] leading-relaxed text-warning">
        <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
        <p><b>Test-mode limits:</b> {note.note}{" "}
          <a href={note.docsUrl} target="_blank" rel="noopener" className="font-medium underline">{p.name} guide</a></p>
      </div>
    </Drawer>
  );
}

export default function Connections() {
  const { boot } = useApp();
  const toast = useToast();
  const [sp, setSp] = useSearchParams();
  const selected = boot.platforms.find((p) => p.id === sp.get("platform"));

  // OAuth callback result: toast once (StrictMode runs effects twice in dev), then clear the params.
  const handled = useRef(false);
  useEffect(() => {
    const ok = sp.get("connected"), err = sp.get("error");
    if ((!ok && !err) || handled.current) return;
    handled.current = true;
    const name = boot.platforms.find((p) => p.id === ok)?.name ?? ok;
    if (ok) toast(`${name} connected.`);
    if (err) toast(`Could not connect: ${oauthErrorMessage(err)}`, "error");
    const next = new URLSearchParams(sp);
    next.delete("connected"); next.delete("error");
    if (ok && !next.get("platform")) next.set("platform", ok);
    setSp(next, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const connected = new Set(boot.accounts.map((a) => a.platform)).size;
  const open = (id: string | null) => { const n = new URLSearchParams(sp); id ? n.set("platform", id) : n.delete("platform"); setSp(n); };

  return (
    <>
      <PageHeader title="Connections" subtitle={`${connected} connected · ${boot.platforms.length - connected} to set up`} />
      <ul className="grid grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-3">
        {boot.platforms.map((p) => {
          const st = steps(p);
          const accts = boot.accounts.filter((a) => a.platform === p.id);
          const stale = accts.some((a) => a.status === "reconnect");
          const text = stale ? "Needs reconnecting"
            : accts.length ? accts.slice(0, 2).map((a) => a.username ?? a.displayName).join(", ") + (accts.length > 2 ? ` +${accts.length - 2}` : "") + " connected"
            : p.appConfigured ? "Keys saved · connect an account"
            : `Not set up · ${PLATFORM_NOTES[p.id].minutes} min`;
          return (
            <li key={p.id}>
              <button
                type="button" onClick={() => open(p.id)} aria-haspopup="dialog"
                className={cx("flex h-full w-full flex-col gap-3 rounded-xl border bg-bg-elevated p-4 text-left transition-colors hover:bg-bg-subtle", selected?.id === p.id ? "border-[1.5px] border-accent" : "border-border")}
              >
                <span className="flex items-center gap-2.5">
                  <PlatformTile platform={p.id} />
                  <span className="text-[15px] font-semibold">{p.name}</span>
                </span>
                <span className="flex gap-1" role="img" aria-label={`${st.filter(Boolean).length} of 3 steps done`}>
                  {st.map((d, i) => <span key={i} className={cx("h-1 flex-1 rounded-full", d ? "bg-accent" : "bg-bg-subtle")} />)}
                </span>
                <span className={cx("text-[12.5px]", stale ? "text-warning" : "text-text-muted")}>{text}</span>
              </button>
            </li>
          );
        })}
      </ul>
      <p className="mt-5 text-[12.5px] text-text-muted">Each bar is one step: developer app, keys saved, account connected.</p>
      {selected ? <PlatformDrawer key={selected.id} p={selected} accounts={boot.accounts.filter((a) => a.platform === selected.id)} onClose={() => open(null)} /> : null}
    </>
  );
}
