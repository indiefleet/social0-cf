import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { Check, ExternalLink } from "lucide-react";
import type { PlatformInfo } from "../../../src/shared/api";
import { PLATFORM_NOTES } from "../../../src/shared/platform-notes";
import { useApp } from "../lib/app";
import { AgentSnippets } from "../components/AgentSnippets";
import { PlatformTile } from "../components/PlatformIcon";
import { PageHeader, StatusPill, button, card, cx } from "../components/ui";

function Step({ n, done, active, title, desc, aside, children }: {
  n: number; done?: boolean; active?: boolean; title: string; desc: string; aside?: ReactNode; children?: ReactNode;
}) {
  return (
    <section className={cx("flex flex-col gap-4 rounded-xl border bg-bg-elevated p-5", active ? "border-accent border-[1.5px]" : "border-border")}>
      <div className="flex items-center gap-3.5">
        <span
          aria-hidden
          className={cx("flex size-[26px] shrink-0 items-center justify-center rounded-full text-[13px] font-bold",
            done ? "bg-accent text-accent-foreground" : cx("border-2", active ? "border-accent text-ok" : "border-border text-text-muted"))}
        >
          {done ? <Check className="size-3.5" strokeWidth={3} /> : n}
        </span>
        <div className="min-w-0 flex-1">
          <h2 className="text-[15px] font-semibold">
            <span className="sr-only">{`Step ${n}${done ? ", done" : ""}: `}</span>{title}
          </h2>
          <p className="text-[13.5px] text-text-muted">{desc}</p>
        </div>
        {aside}
      </div>
      {children}
    </section>
  );
}

function statusOf(p: PlatformInfo) {
  if (p.accountCount > 0) return { tone: "ok" as const, label: "Connected", cta: "Manage" };
  if (p.appConfigured) return { tone: "info" as const, label: "Keys saved", cta: "Connect" };
  return { tone: "neutral" as const, label: "Not set up", cta: "Set up" };
}

export default function Setup() {
  const { boot } = useApp();
  const s = boot.setup;
  const steps = [true, s.platformsConnected > 0, s.apiKeyCreated, s.postScheduled];
  const doneCount = steps.filter(Boolean).length;
  const connectActive = !steps[1];

  return (
    <div className="flex flex-col gap-5">
      <PageHeader
        title="Get started"
        subtitle="Your own Social0, running on your Cloudflare account. About 10 minutes per platform."
        actions={<a href="https://docs.social0.app/self-host" target="_blank" rel="noopener" className={cx(button("outline"))}>Setup docs <ExternalLink className="size-3.5" aria-hidden /></a>}
      />
      <div role="progressbar" aria-label="Setup progress" aria-valuemin={0} aria-valuemax={4} aria-valuenow={doneCount} className="h-1.5 overflow-hidden rounded-full bg-bg-subtle">
        <div className="h-full bg-accent transition-all" style={{ width: `${(doneCount / 4) * 100}%` }} />
      </div>

      <Step n={1} done title="Admin login set" desc="Signed in with the ADMIN_PASSWORD you chose when deploying." aside={<StatusPill tone="ok">Done</StatusPill>} />

      <Step
        n={2} done={steps[1]} active={connectActive} title="Connect your platforms"
        desc="Each one uses your own developer app in test mode. No app review needed."
        aside={<StatusPill tone={steps[1] ? "ok" : "warn"}>{`${new Set(boot.accounts.map((a) => a.platform)).size} of ${boot.platforms.length}`}</StatusPill>}
      >
        <ul className="divide-y divide-border-subtle overflow-hidden rounded-[10px] border border-border-subtle">
          {boot.platforms.map((p) => {
            const st = statusOf(p);
            return (
              <li key={p.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3.5 py-2.5 text-sm">
                <PlatformTile platform={p.id} size={28} />
                <span className="w-[100px] font-semibold">{p.name}</span>
                <span className="min-w-[10rem] flex-1 text-[13px] text-text-muted">{PLATFORM_NOTES[p.id].note}</span>
                <StatusPill tone={st.tone}>{st.label}</StatusPill>
                <Link to={`/connections?platform=${p.id}`} aria-label={`${st.cta} ${p.name}`} className={button("outline")}>{st.cta}</Link>
              </li>
            );
          })}
        </ul>
      </Step>

      <Step n={3} done={steps[2]} title="Hand it to your AI agent" desc="The Social0 CLI and MCP server work with your instance. Claude Code, Cursor, Codex…">
        <AgentSnippets instanceUrl={boot.instanceUrl} />
        <p className="text-[13px] text-text-muted">
          You need an API key first. <Link to="/settings#api-keys" className="font-medium text-ok underline-offset-2 hover:underline">Create one in Settings</Link>.
        </p>
      </Step>

      <Step
        n={4} done={steps[3]} title="Schedule your first post"
        desc="Write once, pick platforms, pick a time. It publishes from your account, even with this tab closed."
        aside={<Link to="/new" className={button("primary")}>New post</Link>}
      />
    </div>
  );
}
