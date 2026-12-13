import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import type { ApiKeyDTO } from "../../../src/shared/api";
import { api } from "../lib/api";
import { fmtTime, useApp } from "../lib/app";
import { AgentSnippets } from "../components/AgentSnippets";
import { CodeBlock, CopyButton, ErrorBox, Field, PageHeader, button, card, cx, inputCls, useToast } from "../components/ui";

const Section = ({ id, title, desc, children }: { id?: string; title: string; desc?: string; children: React.ReactNode }) => (
  <section id={id} aria-labelledby={`${id ?? title}-h`} className={cx(card, "flex scroll-mt-6 flex-col gap-4 p-5")}>
    <div>
      <h2 id={`${id ?? title}-h`} className="text-[15px] font-semibold">{title}</h2>
      {desc ? <p className="text-[13.5px] text-text-muted">{desc}</p> : null}
    </div>
    {children}
  </section>
);

export default function Settings() {
  const { boot, reload } = useApp();
  const toast = useToast();
  const nav = useNavigate();
  const { hash } = useLocation();
  const [tz, setTz] = useState(boot.timezone);
  const [keys, setKeys] = useState<ApiKeyDTO[] | null>(null);
  const [keysErr, setKeysErr] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [fresh, setFresh] = useState<{ name: string; key: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const zones = (() => {
    const z = typeof Intl.supportedValuesOf === "function" ? Intl.supportedValuesOf("timeZone") : ["UTC"];
    return z.includes(boot.timezone) ? z : [boot.timezone, ...z];
  })();

  const loadKeys = useCallback(() => api<ApiKeyDTO[]>("GET", "/api/keys").then((k) => { setKeys(k); setKeysErr(null); }).catch((e) => setKeysErr(e.message)), []);
  useEffect(() => { loadKeys(); }, [loadKeys]);
  useEffect(() => { if (hash && keys) document.getElementById(hash.slice(1))?.scrollIntoView(); }, [hash, keys]);

  async function saveTz(v: string) {
    const prev = tz;
    setTz(v);
    try { await api("PUT", "/api/settings", { timezone: v }); await reload(); toast("Timezone saved."); }
    catch (e) { setTz(prev); toast(e instanceof Error ? e.message : "Could not save", "error"); }
  }

  async function createKey(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const k = await api<ApiKeyDTO & { key: string }>("POST", "/api/keys", { name: name.trim() });
      setFresh({ name: k.name, key: k.key });
      setName("");
      await loadKeys(); reload();
    } catch (e) { toast(e instanceof Error ? e.message : "Could not create key", "error"); }
    setBusy(false);
  }

  async function revoke(k: ApiKeyDTO) {
    if (!confirm(`Revoke "${k.name}"? Anything using it stops working.`)) return;
    try { await api("DELETE", `/api/keys/${k.id}`); await loadKeys(); } catch (e) { toast(e instanceof Error ? e.message : "Could not revoke", "error"); }
  }

  async function signOut() {
    await api("POST", "/api/logout").catch(() => {});
    nav("/login", { replace: true });
  }

  return (
    <div className="flex flex-col gap-5">
      <PageHeader title="Settings" actions={<button type="button" onClick={signOut} className={button("outline")}>Sign out</button>} />

      <Section title="Timezone" desc="Scheduled times are entered and shown in this timezone.">
        <Field label="Timezone">
          <select value={tz} onChange={(e) => saveTz(e.target.value)} className={cx(inputCls, "max-w-sm")}>
            {zones.map((z) => <option key={z} value={z}>{z.replace(/_/g, " ")}</option>)}
          </select>
        </Field>
      </Section>

      <Section id="api-keys" title="API keys" desc="Keys let the Social0 CLI, MCP server and your own scripts use this instance.">
        <form onSubmit={createKey} className="flex flex-wrap items-end gap-2">
          <div className="min-w-[12rem] flex-1">
            <Field label="Key name"><input value={name} onChange={(e) => setName(e.target.value)} required maxLength={60} placeholder="Claude Code on my laptop" className={inputCls} /></Field>
          </div>
          <button type="submit" disabled={busy || !name.trim()} className={cx(button("primary"), "!py-2")}>Create key</button>
        </form>

        {fresh ? (
          <div role="status" className="flex flex-col gap-2 rounded-lg border border-warning-border bg-warning-soft p-3.5 text-[13px] text-warning">
            <p><b>Copy "{fresh.name}" now.</b> It is shown only once.</p>
            <div className="flex items-center gap-2 rounded-lg bg-code-bg p-2 pl-3 text-code-text">
              <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap font-mono text-[12.5px]">{fresh.key}</code>
              <CopyButton text={fresh.key} />
            </div>
            <button type="button" onClick={() => setFresh(null)} className="self-start text-xs font-medium underline">I have saved it</button>
          </div>
        ) : null}

        {keysErr ? <ErrorBox message={keysErr} onRetry={loadKeys} /> : keys === null ? <p className="text-sm text-text-muted">Loading…</p> : keys.length === 0 ? (
          <p className="text-sm text-text-muted">No keys yet.</p>
        ) : (
          <ul className="divide-y divide-border-subtle rounded-[10px] border border-border-subtle">
            {keys.map((k) => (
              <li key={k.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3.5 py-2.5 text-sm">
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{k.name}</span>
                  <span className="text-xs text-text-muted"><code className="font-mono">{k.prefix}…</code> · created {fmtTime(k.createdAt, boot.timezone)} · {k.lastUsedAt ? `used ${fmtTime(k.lastUsedAt, boot.timezone)}` : "never used"}</span>
                </span>
                <button type="button" onClick={() => revoke(k)} aria-label={`Revoke ${k.name}`} className={button("danger")}>Revoke</button>
              </li>
            ))}
          </ul>
        )}
      </Section>

      <Section title="Use with your AI agent" desc="Works with Claude Code, Cursor, Codex and anything that speaks MCP or runs shell commands.">
        <AgentSnippets instanceUrl={boot.instanceUrl} apiKey={fresh?.key} />
      </Section>

      <Section title="Admin password" desc="The dashboard password is a Worker secret, so it is changed from your terminal, not here.">
        <CodeBlock text="npx wrangler secret put ADMIN_PASSWORD" />
      </Section>
    </div>
  );
}
