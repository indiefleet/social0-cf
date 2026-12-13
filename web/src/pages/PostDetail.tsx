import { useCallback, useEffect, useState } from "react";
import { Link, useNavigate, useParams } from "react-router-dom";
import { ExternalLink } from "lucide-react";
import type { PostDTO } from "../../../src/shared/api";
import { api } from "../lib/api";
import { fmtTime, useApp } from "../lib/app";
import { DELIVERY_STATUS, POST_STATUS } from "../lib/status";
import { usePostRefresh } from "../lib/polling";
import { PlatformIcon } from "../components/PlatformIcon";
import { ErrorBox, PageHeader, Spinner, StatusPill, button, card, cx, useToast } from "../components/ui";
import { postTime } from "./Posts";

export default function PostDetail() {
  const { id } = useParams();
  const { boot, reload } = useApp();
  const toast = useToast();
  const nav = useNavigate();
  const [post, setPost] = useState<PostDTO | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (quiet = false) => {
    try { setPost(await api<PostDTO>("GET", `/api/posts/${id}`)); setErr(null); }
    catch (e) {
      // A failed background refresh keeps the post on screen; the next poll tries again.
      if (quiet) console.warn("Refreshing the post failed", e);
      else setErr(e instanceof Error ? e.message : "Could not load post");
    }
  }, [id]);
  useEffect(() => { load(); }, [load]);
  const refresh = useCallback(() => { load(true); }, [load]);
  usePostRefresh(post ? [post] : null, refresh);

  if (err) return <ErrorBox message={err} onRetry={() => load()} />;
  if (!post) return <Spinner />;
  const st = POST_STATUS[post.status];
  const tz = boot.timezone;

  async function act(what: "retry" | "delete") {
    if (what === "delete" && !confirm("Delete this post? This cannot be undone.")) return;
    setBusy(true);
    try {
      if (what === "retry") { await api("POST", `/api/posts/${id}/retry`); await load(); }
      else { await api("DELETE", `/api/posts/${id}`); reload(); nav("/posts"); return; }
    } catch (e) { toast(e instanceof Error ? e.message : "Action failed", "error"); }
    setBusy(false);
  }

  return (
    <>
      <PageHeader
        title="Post"
        subtitle={<><Link to="/posts" className="text-ok hover:underline">All posts</Link> · {fmtTime(postTime(post), tz)}</>}
        actions={<>
          {post.status === "draft" || post.status === "scheduled" ? <Link to={`/new?edit=${post.id}`} className={button("outline")}>Edit</Link> : null}
          {post.status === "failed" || post.status === "partial" ? <button type="button" disabled={busy} onClick={() => act("retry")} className={button("outline")}>Retry failed</button> : null}
          <button type="button" disabled={busy} onClick={() => act("delete")} className={button("danger")}>Delete</button>
        </>}
      />
      <div className="flex flex-col gap-5">
        <section className={cx(card, "flex flex-col gap-3 p-5")}>
          <div><StatusPill tone={st.tone} pulse={post.status === "publishing"}>{st.label}</StatusPill></div>
          <p className="whitespace-pre-wrap break-words text-[15px] leading-relaxed">{post.text || <span className="text-text-muted">No text</span>}</p>
          {post.media.length ? (
            <ul className="flex flex-wrap gap-2">
              {post.media.map((m) => (
                <li key={m.id} className="h-24 w-24 overflow-hidden rounded-lg border border-border bg-bg-subtle">
                  {m.mime.startsWith("video/") ? <video src={m.url} controls className="h-full w-full object-cover" /> : <img src={m.url} alt={m.filename} className="h-full w-full object-cover" />}
                </li>
              ))}
            </ul>
          ) : null}
        </section>

        <section aria-labelledby="deliveries">
          <h2 id="deliveries" className="mb-2 text-sm font-semibold">Deliveries</h2>
          {post.deliveries.length === 0 ? <p className="text-sm text-text-muted">Not assigned to any account yet.</p> : (
            <ul className={cx(card, "divide-y divide-border-subtle")}>
              {post.deliveries.map((d) => {
                const ds = DELIVERY_STATUS[d.status];
                const acct = boot.accounts.find((a) => a.id === d.accountId);
                return (
                  <li key={d.id} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 p-3.5 text-sm">
                    <PlatformIcon platform={d.platform} size={16} />
                    <span className="min-w-0 flex-1 truncate font-medium">{acct?.username ?? acct?.displayName ?? d.platform}</span>
                    <StatusPill tone={ds.tone} pulse={d.status === "running"}>{ds.label}</StatusPill>
                    {d.attempts > 1 ? <span className="text-xs text-text-muted">{d.attempts} attempts</span> : null}
                    {d.url ? <a href={d.url} target="_blank" rel="noopener" className="inline-flex items-center gap-1 text-[13px] font-medium text-ok hover:underline">View live post <ExternalLink className="size-3" aria-hidden /></a> : null}
                    {d.error ? <p className="w-full text-[13px] text-danger">{d.error}</p> : null}
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        <section aria-labelledby="events">
          <h2 id="events" className="mb-2 text-sm font-semibold">Timeline</h2>
          {post.events?.length ? (
            <ol className="flex flex-col gap-3 border-l border-border pl-4">
              {post.events.map((e, i) => (
                <li key={i} className="relative text-sm">
                  <span aria-hidden className="absolute -left-[21px] top-1.5 size-2 rounded-full bg-border" />
                  <span className="font-medium">{e.type.replace(/[_.]/g, " ")}</span>
                  {e.message ? <span className="text-text-muted"> · {e.message}</span> : null}
                  <time className="block text-xs text-text-muted" dateTime={new Date(e.createdAt).toISOString()}>{fmtTime(e.createdAt, tz)}</time>
                </li>
              ))}
            </ol>
          ) : <p className="text-sm text-text-muted">No events yet.</p>}
        </section>
      </div>
    </>
  );
}
