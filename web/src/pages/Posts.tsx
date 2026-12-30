import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { ExternalLink, Pencil, RotateCw, Trash2 } from "lucide-react";
import type { PostDTO } from "../../../src/shared/api";
import { api } from "../lib/api";
import { fmtTime, useApp } from "../lib/app";
import { DELIVERY_STATUS, POST_STATUS } from "../lib/status";
import { usePostRefresh } from "../lib/polling";
import { PlatformIcon } from "../components/PlatformIcon";
import { ErrorBox, PageHeader, Spinner, StatusPill, Tabs, button, card, cx, useToast } from "../components/ui";

const TABS = [
  { value: "scheduled", label: "Scheduled" },
  { value: "published", label: "Published" },
  { value: "failed", label: "Failed" },
  { value: "draft", label: "Drafts" },
] as const;
type Tab = (typeof TABS)[number]["value"];

const PAGE = 200;

const EMPTY: Record<Tab, string> = {
  scheduled: "Nothing scheduled.",
  published: "Nothing published yet.",
  failed: "No failed posts. Good.",
  draft: "No drafts.",
};

export function postTime(p: PostDTO) {
  return p.publishedAt ?? p.scheduledAt ?? p.createdAt;
}

export function Deliveries({ post }: { post: PostDTO }) {
  return (
    <ul className="flex flex-wrap items-center gap-1.5">
      {post.deliveries.map((d) => {
        const s = DELIVERY_STATUS[d.status];
        const label = `${d.platform}: ${s.label}${d.error ? ` (${d.error})` : ""}`;
        const inner = (
          <>
            <PlatformIcon platform={d.platform} size={13} />
            <span className={cx("size-1.5 rounded-full", d.status === "published" ? "bg-ok" : d.status === "failed" ? "bg-danger" : "animate-pulse bg-info")} aria-hidden />
          </>
        );
        const cls = "inline-flex items-center gap-1 rounded-md bg-chip px-1.5 py-1";
        return (
          <li key={d.id}>
            {d.url ? (
              <a href={d.url} target="_blank" rel="noopener" title={label} aria-label={`${label}. Open live post`} className={cx(cls, "hover:bg-bg-muted")}>{inner}<ExternalLink className="size-3 text-text-muted" aria-hidden /></a>
            ) : (
              <span title={label} role="img" aria-label={label} className={cls}>{inner}</span>
            )}
          </li>
        );
      })}
    </ul>
  );
}

export default function Posts() {
  const { boot, reload } = useApp();
  const toast = useToast();
  const [sp, setSp] = useSearchParams();
  const tab = (TABS.find((t) => t.value === sp.get("status"))?.value ?? "scheduled") as Tab;
  const [posts, setPosts] = useState<PostDTO[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const shown = useRef(tab);
  shown.current = tab;
  const [limit, setLimit] = useState(PAGE);
  const load = useCallback(async (quiet = false) => {
    if (!quiet) setPosts(null);
    try {
      const list = await api<PostDTO[]>("GET", `/api/posts?status=${tab}&limit=${limit}`);
      // A late answer for the tab that was open before must not replace this one's posts.
      if (shown.current !== tab) return;
      setPosts(list);
      setErr(null);
    } catch (e) {
      if (shown.current !== tab) return;
      // A failed background refresh keeps the list on screen; the next poll tries again.
      if (quiet) console.warn("Refreshing posts failed", e);
      else setErr(e instanceof Error ? e.message : "Could not load posts");
    }
  }, [tab, limit]);

  useEffect(() => { load(); }, [load]);
  const refresh = useCallback(() => { load(true); }, [load]);
  usePostRefresh(posts, refresh);

  async function act(p: PostDTO, what: "retry" | "delete") {
    if (what === "delete" && !confirm("Delete this post? This cannot be undone.")) return;
    setBusy(p.id);
    try {
      if (what === "retry") await api("POST", `/api/posts/${p.id}/retry`);
      else await api("DELETE", `/api/posts/${p.id}`);
      await load(true);
      reload();
    } catch (e) { toast(e instanceof Error ? e.message : "Action failed", "error"); }
    setBusy(null);
  }

  return (
    <>
      <PageHeader title="Posts" actions={<Link to="/new" className={button("primary")}>New post</Link>}>
        <Tabs label="Post status" items={[...TABS]} value={tab} onChange={(v) => { setLimit(PAGE); setSp(v === "scheduled" ? {} : { status: v }); }} />
      </PageHeader>

      {err ? <ErrorBox message={err} onRetry={() => load()} /> : posts === null ? <Spinner /> : posts.length === 0 ? (
        <div className={cx(card, "px-6 py-10 text-center")}>
          <p className="text-sm text-text-muted">{EMPTY[tab]}</p>
          {tab === "scheduled" ? <Link to={boot.accounts.length ? "/new" : "/connections"} className={cx(button("outline"), "mt-4")}>{boot.accounts.length ? "Write a post" : "Connect an account"}</Link> : null}
        </div>
      ) : (
        <ul className={cx(card, "divide-y divide-border-subtle")}>
          {posts.map((p) => {
            const st = POST_STATUS[p.status];
            return (
              <li key={p.id} className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center">
                <div className="min-w-0 flex-1">
                  <Link to={`/posts/${p.id}`} className="line-clamp-2 break-words text-[14.5px] font-medium hover:underline">
                    {p.text || (p.media.length ? `${p.media.length} media file${p.media.length > 1 ? "s" : ""}` : "(empty)")}
                  </Link>
                  <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs text-text-muted">
                    <StatusPill tone={st.tone} pulse={p.status === "publishing"}>{st.label}</StatusPill>
                    <time dateTime={new Date(postTime(p)).toISOString()}>{fmtTime(postTime(p), boot.timezone)}</time>
                    <Deliveries post={p} />
                  </div>
                  {p.status === "failed" ? <p className="mt-1.5 text-xs text-danger">{p.deliveries.find((d) => d.error)?.error}</p> : null}
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  {p.status === "draft" || p.status === "scheduled" ? (
                    <Link to={`/new?edit=${p.id}`} aria-label="Edit post" title="Edit" className={button("ghost")}><Pencil className="size-4" aria-hidden /></Link>
                  ) : null}
                  {p.status === "failed" || p.status === "partial" ? (
                    <button type="button" disabled={busy === p.id} onClick={() => act(p, "retry")} className={button("outline")}><RotateCw className="size-3.5" aria-hidden /> Retry</button>
                  ) : null}
                  <button type="button" disabled={busy === p.id} onClick={() => act(p, "delete")} aria-label="Delete post" title="Delete" className={button("ghost")}><Trash2 className="size-4" aria-hidden /></button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      {posts && posts.length >= limit ? (
        <button type="button" onClick={() => setLimit(limit + PAGE)} className={cx(button("outline"), "mt-4")}>Show more posts</button>
      ) : null}
    </>
  );
}
