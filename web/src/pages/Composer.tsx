import { useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { ImagePlus, TriangleAlert, X } from "lucide-react";
import type { CreatePost, MediaDTO, PostDTO } from "../../../src/shared/api";
import { api, uploadMedia } from "../lib/api";
import { fromLocalInput, toLocalInput, useApp } from "../lib/app";
import { fitImage, fmtMB } from "../lib/image";
import { countChars, countFor, imageByteCap, imageTypesFor, UPLOAD_VIDEO_TYPES } from "../../../src/shared/limits";
import { AccountAvatar } from "../components/PlatformIcon";
import { ErrorBox, Field, PageHeader, Spinner, button, card, cx, inputCls, useToast } from "../components/ui";

const MB = 1048576;
const VIDEO_CAP = 100 * MB;
const TIKTOK_PRIVACY = [
  ["SELF_ONLY", "Only me"],
  ["MUTUAL_FOLLOW_FRIENDS", "Friends"],
  ["FOLLOWER_OF_CREATOR", "Followers"],
  ["PUBLIC_TO_EVERYONE", "Everyone"],
] as const;

type Item = { key: string; name: string; mime: string; preview: string; progress: number; media?: MediaDTO; error?: string };

const VIDEO_TYPES: readonly string[] = UPLOAD_VIDEO_TYPES;
const revoke = (i: Item) => { if (i.preview.startsWith("blob:")) URL.revokeObjectURL(i.preview); };

/** What was being written when the session ended, so signing in again brings it back. */
type Unsaved = {
  newId: string;
  text: string; picked: string[]; items: Item[]; privacy: string; options: Record<string, unknown>;
  mode: "now" | "schedule"; when: string; opened: { updatedAt: number; when?: string; scheduledAt?: number } | null;
};
const unsavedKey = (editId: string | null) => `s0:unsaved:${editId ?? "new"}`;
function takeUnsaved(editId: string | null): Unsaved | null {
  const raw = sessionStorage.getItem(unsavedKey(editId));
  sessionStorage.removeItem(unsavedKey(editId));
  try { return raw ? JSON.parse(raw) : null; } catch { return null; }
}

/** One composer per post: "New post" clicked while editing kept the old text and its hidden options. */
export default function ComposerPage() {
  const editId = useSearchParams()[0].get("edit");
  return <Composer key={editId ?? "new"} editId={editId} />;
}

function Composer({ editId }: { editId: string | null }) {
  const { boot, reload } = useApp();
  const toast = useToast();
  const nav = useNavigate();
  const tz = boot.timezone;

  const [text, setText] = useState("");
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [items, setItems] = useState<Item[]>([]);
  const [privacy, setPrivacy] = useState("SELF_ONLY");
  /** Options set through the API (first comment, link, ...): not shown here, but an edit must not drop them. */
  const [options, setOptions] = useState<Record<string, unknown>>({});
  const [mode, setMode] = useState<"now" | "schedule">("schedule");
  const [when, setWhen] = useState(() => toLocalInput(Date.now() + 3600_000 - (Date.now() % 60_000), tz));
  /** The post as it was opened: its version, and its exact time (the field can't tell the two 01:30s of a clock change apart). */
  const [opened, setOpened] = useState<{ updatedAt: number; when?: string; scheduledAt?: number } | null>(null);
  const [loading, setLoading] = useState(!!editId);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [formErr, setFormErr] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  /** The new post's id: pressing the button again after a lost answer must not post twice. */
  const newId = useRef(crypto.randomUUID() as string);
  const restored = useRef(false);
  useEffect(() => {
    if (restored.current) return;
    const u = takeUnsaved(editId);
    if (u) {
      restored.current = true;
      newId.current = u.newId;
      setText(u.text); setPicked(new Set(u.picked)); setItems(u.items); setPrivacy(u.privacy); setOptions(u.options);
      setMode(u.mode); setWhen(u.when); setOpened(u.opened); setLoading(false);
      return;
    }
    if (!editId) return;
    api<PostDTO>("GET", `/api/posts/${editId}`)
      .then((p) => {
        setText(p.text);
        // Deliveries can point at an account disconnected since; it can't be shown or unpicked, so drop it.
        setPicked(new Set(p.deliveries.map((d) => d.accountId).filter((id) => boot.accounts.some((a) => a.id === id))));
        setItems(p.media.map((m) => ({ key: m.id, name: m.filename, mime: m.mime, preview: m.url, progress: 100, media: m })));
        setOptions(p.options);
        const tt = p.options.tiktok as { privacy?: string; privacyLevel?: string } | undefined;
        if (tt?.privacyLevel || tt?.privacy) setPrivacy((tt.privacyLevel ?? tt.privacy)!);
        const at = p.scheduledAt ? { when: toLocalInput(p.scheduledAt, tz), scheduledAt: p.scheduledAt } : {};
        if (at.when) setWhen(at.when);
        setOpened({ updatedAt: p.updatedAt, ...at });
      })
      .catch((e) => setLoadErr(e.message))
      .finally(() => setLoading(false));
    // boot.accounts is only read to filter the loaded post once.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [editId, tz]);

  const unsaved = useRef<Unsaved | null>(null);
  unsaved.current = loading
    ? null
    : { newId: newId.current, text, picked: [...picked], items: items.filter((i) => i.media).map((i) => ({ ...i, preview: i.media!.url })), privacy, options, mode, when, opened };
  useEffect(() => {
    const keep = () => { if (unsaved.current) sessionStorage.setItem(unsavedKey(editId), JSON.stringify(unsaved.current)); };
    window.addEventListener("s0:unauthed", keep);
    return () => window.removeEventListener("s0:unauthed", keep);
  }, [editId]);

  // Free the blob: previews when the composer goes away.
  const itemsRef = useRef(items);
  itemsRef.current = items;
  useEffect(() => () => itemsRef.current.forEach(revoke), []);

  const accounts = boot.accounts.filter((a) => a.status === "active" || picked.has(a.id));
  const selected = useMemo(() => boot.accounts.filter((a) => picked.has(a.id)), [boot.accounts, picked]);
  const selPlatforms = useMemo(() => boot.platforms.filter((p) => selected.some((a) => a.platform === p.id)), [boot.platforms, selected]);
  const selIds = selPlatforms.map((p) => p.id);
  const uploading = items.some((i) => !i.media && !i.error);
  const media = items.filter((i) => i.media);
  const n = countChars(text);

  const warnings: string[] = [];
  for (const p of selPlatforms) {
    if (!p.limits.textOnly && media.length === 0) warnings.push(`${p.name} needs an image or video. A text-only post will fail there.`);
    const imgs = media.filter((i) => i.mime.startsWith("image/")).length;
    if (imgs > p.limits.maxImages) warnings.push(`${p.name} takes at most ${p.limits.maxImages} images.`);
    if (!p.limits.allowsVideo && media.some((i) => i.mime.startsWith("video/"))) warnings.push(`${p.name} does not accept video here.`);
  }
  const tooBig = selPlatforms.filter((p) => media.some((i) => i.mime.startsWith("image/") && i.media!.size > imageByteCap([p.id], i.mime)));
  if (tooBig.length)
    warnings.push(`Some images are too large for ${tooBig.map((p) => p.name).join(", ")}. Remove and re-add them with these accounts selected to compress them.`);
  const over = selPlatforms.filter((p) => countFor(p.id, text) > p.limits.maxChars);

  const removed = useRef(new Set<string>());
  async function addFiles(files: FileList | null) {
    if (!files) return;
    // All of them are listed first: with one listed at a time, removing it let the post go without the rest.
    const added = Array.from(files).map((file) => ({ file, item: { key: crypto.randomUUID(), name: file.name, mime: file.type, preview: URL.createObjectURL(file), progress: 0 } as Item }));
    setItems((cur) => [...cur, ...added.map((a) => a.item)]);
    for (const { file, item: { key } } of added) {
      if (removed.current.has(key)) continue;
      const patch = (p: Partial<Item>) => setItems((cur) => cur.map((i) => (i.key === key ? { ...i, ...p } : i)));
      try {
        let blob: Blob = file, name = file.name;
        if (file.type.startsWith("video/")) {
          if (!VIDEO_TYPES.includes(file.type)) throw new Error(`${file.name} is not MP4, MOV or WebM. Convert it first.`);
          if (file.size > VIDEO_CAP) throw new Error(`${file.name} is ${fmtMB(file.size)}. Videos can be at most 100 MB.`);
        } else if (file.type.startsWith("image/")) {
          ({ blob, name } = await fitImage(file, imageByteCap(selIds, file.type), imageTypesFor(selIds)));
        } else throw new Error(`${file.name} is not an image or video.`);
        patch({ mime: blob.type || file.type, name });
        const m = await uploadMedia(blob, name, (progress) => patch({ progress }));
        patch({ media: m, progress: 100 });
      } catch (e) {
        patch({ error: e instanceof Error ? e.message : "Upload failed" });
      }
    }
    if (fileRef.current) fileRef.current.value = "";
  }

  async function submit(kind: "publish" | "draft") {
    setFormErr(null);
    if (!text.trim() && media.length === 0) return setFormErr("Write something or add media first.");
    if (uploading) return setFormErr("Wait for uploads to finish.");
    if (items.some((i) => i.error)) return setFormErr("A file couldn't be added. Remove it, or add it again, before you post.");
    if (kind === "publish") {
      if (!picked.size) return setFormErr("Pick at least one account.");
      if (over.length) return setFormErr(`Too long for ${over.map((p) => p.name).join(", ")}.`);
    }
    let scheduledAt: number | null = null;
    if (kind === "publish" && mode === "schedule" || kind === "draft" && mode === "schedule" && when) {
      scheduledAt = opened?.scheduledAt && opened.when === when ? opened.scheduledAt : fromLocalInput(when, tz);
      if (kind === "publish" && !(scheduledAt > Date.now())) return setFormErr("Pick a time in the future.");
    }
    const body: CreatePost = {
      text, mediaIds: media.map((i) => i.media!.id), accountIds: [...picked],
      options: selPlatforms.some((p) => p.id === "tiktok")
        ? { ...options, tiktok: { ...(options.tiktok as object | undefined), privacyLevel: undefined, privacy } }
        : options,
      scheduledAt, draft: kind === "draft",
    };
    setBusy(true);
    try {
      await (editId ? api("PATCH", `/api/posts/${editId}`, { ...body, updatedAt: opened?.updatedAt }) : api("POST", "/api/posts", { ...body, id: newId.current }));
      await reload();
      toast(kind === "draft" ? "Draft saved." : mode === "now" ? "Publishing now." : "Post scheduled.");
      // A post sent now is "publishing" for a while; it shows on the default tab, not under Published.
      nav(kind === "draft" ? "/posts?status=draft" : "/posts");
    } catch (e) {
      setFormErr(e instanceof Error ? e.message : "Could not save the post");
      setBusy(false);
    }
  }

  if (loading) return <Spinner />;
  if (loadErr) return <ErrorBox message={loadErr} />;

  if (!boot.accounts.length)
    return (
      <>
        <PageHeader title="New post" />
        <div className={cx(card, "p-6 text-center")}>
          <p className="text-sm text-text-muted">Connect at least one account before you post.</p>
          <Link to="/connections" className={cx(button("primary"), "mt-4")}>Go to Connections</Link>
        </div>
      </>
    );

  return (
    <form onSubmit={(e) => { e.preventDefault(); submit("publish"); }} className="flex flex-col gap-5">
      <PageHeader title={editId ? "Edit post" : "New post"} />

      <fieldset className="flex flex-col gap-2">
        <legend className="mb-1 text-[12.5px] font-semibold">Post to</legend>
        <div className="flex flex-wrap gap-2">
          {accounts.map((a) => {
            const on = picked.has(a.id);
            const label = a.username ?? a.displayName ?? a.platform;
            return (
              <button
                key={a.id} type="button" aria-pressed={on}
                onClick={() => setPicked((s) => { const x = new Set(s); on ? x.delete(a.id) : x.add(a.id); return x; })}
                className={cx("flex items-center gap-2 rounded-full border py-1 pl-1 pr-3 text-sm", on ? "border-accent bg-ok-soft font-medium" : "border-border bg-bg-elevated text-text-muted hover:bg-bg-subtle")}
              >
                <AccountAvatar platform={a.platform} name={label} url={a.avatarUrl} size={28} />
                <span className="max-w-[10rem] truncate">{label}</span>
              </button>
            );
          })}
        </div>
      </fieldset>

      <div className={cx(card, "flex flex-col")}>
        <label htmlFor="post-text" className="sr-only">Post text</label>
        <textarea
          id="post-text" value={text} onChange={(e) => setText(e.target.value)} rows={7} placeholder="What do you want to say?"
          className="w-full resize-y rounded-t-xl bg-transparent p-4 text-[15px] leading-relaxed placeholder:text-text-subtle focus-visible:outline-offset-[-2px]"
        />
        {items.length ? (
          <ul className="flex flex-wrap gap-3 px-4 pb-3">
            {items.map((i) => (
              <li key={i.key} className="relative w-28">
                <div className={cx("flex h-20 items-center justify-center overflow-hidden rounded-lg border bg-bg-subtle", i.error ? "border-danger-border" : "border-border")}>
                  {i.mime.startsWith("video/") ? <video src={i.preview} muted className="h-full w-full object-cover" /> : <img src={i.preview} alt={i.name} className="h-full w-full object-cover" />}
                </div>
                {!i.media && !i.error ? (
                  <div role="progressbar" aria-label={`Uploading ${i.name}`} aria-valuenow={i.progress} aria-valuemin={0} aria-valuemax={100} className="mt-1.5 h-1 overflow-hidden rounded-full bg-bg-subtle">
                    <div className="h-full bg-accent transition-all" style={{ width: `${Math.max(i.progress, 4)}%` }} />
                  </div>
                ) : <p className="mt-1 truncate text-xs text-text-muted">{i.media ? `${i.name} · ${fmtMB(i.media.size)}` : i.name}</p>}
                <button type="button" aria-label={`Remove ${i.name}`} onClick={() => { removed.current.add(i.key); revoke(i); setItems((c) => c.filter((x) => x.key !== i.key)); }}
                  className="absolute -right-1.5 -top-1.5 flex size-5 items-center justify-center rounded-full border border-border bg-bg-elevated text-text-muted hover:text-text">
                  <X className="size-3" aria-hidden />
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        {items.filter((i) => i.error).map((i) => <p key={i.key} role="alert" className="px-4 pb-2 text-[13px] text-danger">{i.error}</p>)}
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-border-subtle px-3 py-2">
          <input ref={fileRef} id="file" type="file" multiple accept="image/*,video/*" className="sr-only" onChange={(e) => addFiles(e.target.files)} />
          <button type="button" onClick={() => fileRef.current?.click()} className={button("ghost")}><ImagePlus className="size-4" aria-hidden /> Add media</button>
          <span className="text-xs text-text-subtle">Images are shrunk to {fmtMB(imageByteCap(selIds, "image/jpeg"))} automatically. Videos up to 100 MB.</span>
          <div className="ml-auto flex flex-wrap gap-x-3 gap-y-1 text-xs tabular-nums" aria-live="polite">
            {selPlatforms.length === 0 ? <span className="text-text-subtle">{n} characters</span> : selPlatforms.map((p) => (
              <span key={p.id} className={countFor(p.id, text) > p.limits.maxChars ? "font-semibold text-danger" : "text-text-muted"}>{p.name} {countFor(p.id, text)}/{p.limits.maxChars}</span>
            ))}
          </div>
        </div>
      </div>

      {warnings.map((w) => (
        <p key={w} role="status" className="flex gap-2 rounded-lg border border-warning-border bg-warning-soft px-3 py-2 text-[13px] text-warning">
          <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />{w}
        </p>
      ))}

      {selPlatforms.some((p) => p.id === "tiktok") ? (
        <div className={cx(card, "p-4")}>
          <Field label="TikTok privacy" help="Apps that have not passed TikTok's audit can only post privately. Your posts will show as Only me until the app is audited, whatever you pick here.">
            <select value={privacy} onChange={(e) => setPrivacy(e.target.value)} className={cx(inputCls, "max-w-xs")}>
              {TIKTOK_PRIVACY.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          </Field>
        </div>
      ) : null}

      <div className={cx(card, "flex flex-col gap-4 p-4")}>
        <fieldset className="flex flex-wrap gap-x-6 gap-y-2">
          <legend className="sr-only">When to post</legend>
          {([["schedule", "Schedule"], ["now", "Post now"]] as const).map(([v, l]) => (
            <label key={v} className="flex items-center gap-2 text-sm font-medium">
              <input type="radio" name="when" checked={mode === v} onChange={() => setMode(v)} className="size-4 accent-[var(--accent)]" /> {l}
            </label>
          ))}
        </fieldset>
        {mode === "schedule" ? (
          <Field label={`Date and time (${tz})`}>
            <input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} required className={cx(inputCls, "max-w-xs")} />
          </Field>
        ) : null}
      </div>

      {formErr ? <ErrorBox message={formErr} /> : null}
      <div className="flex flex-wrap gap-2">
        <button type="submit" disabled={busy || uploading} className={cx(button("accent"), "!px-5 !py-2.5")}>
          {busy ? "Saving…" : mode === "now" ? "Post now" : editId ? "Save and schedule" : "Schedule post"}
        </button>
        <button type="button" disabled={busy || uploading} onClick={() => submit("draft")} className={cx(button("outline"), "!px-4 !py-2.5")}>Save draft</button>
      </div>
    </form>
  );
}
