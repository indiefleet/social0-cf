import { PlatformError, type StepResult } from "./types";

/**
 * Graph API version for Facebook and Instagram. Meta removes a version two years after
 * the next one ships (v21.0 is removed on 2027-01-21), after which calls are served by the
 * oldest supported version instead. v26.0 shipped 2026-07-29; bump it before about mid-2028.
 */
export const GRAPH_VERSION = "v26.0";

export function truncate(text: string, max: number, ellipsis = "..."): string {
  const t = text.trim();
  return t.length <= max ? t : t.slice(0, max - ellipsis.length) + ellipsis;
}

export type MetaFail = { message: string; retryable: boolean; reconnect: boolean };

const TRANSIENT_CODES = new Set([1, 2, 4, 17, 32, 341, 613]);

/** Turn a Graph error body into a user-facing message plus retry / reconnect hints. */
export function mapMetaError(status: number, data: unknown, fallback?: string): MetaFail {
  const root = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
  const e = (root.error && typeof root.error === "object" ? root.error : root) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  const title = str(e.error_user_title);
  const raw = str(e.message) || str(e.error_message);
  let message = str(e.error_user_msg) || (title && raw ? `${title}: ${raw}` : raw || title) || fallback || `HTTP ${status}`;
  const code = Number(e.code);

  const needsPerms = /must be granted|impersonating/i.test(message) || code === 10 || (code >= 200 && code < 300);
  const tokenDead = code === 190 || code === 102 || status === 401;
  if (needsPerms) {
    message = "Needs updated permissions. Disconnect and reconnect the account so the app can request the required access.";
  } else if (tokenDead) {
    message = "The access token expired or was revoked. Reconnect the account.";
  }
  const reconnect = needsPerms || tokenDead;
  const retryable = !reconnect && (status >= 500 || status === 429 || TRANSIENT_CODES.has(code) || e.is_transient === true);
  return { message, retryable, reconnect };
}

/** A failed token request: transient failures are retried, anything else needs a new login. */
export function refreshError(g: { status: number; data: unknown }, fallback: string): PlatformError {
  const f = mapMetaError(g.status, g.data, fallback);
  return new PlatformError(f.message, f.retryable, !f.retryable);
}

export function failFrom(status: number, data: unknown, fallback?: string): StepResult {
  return { kind: "error", ...mapMetaError(status, data, fallback) };
}

/** Published id from a Graph response. Ids can be numbers in some payloads; keep them as strings. */
export function parseId(data: unknown): string | null {
  const id = (data as { id?: unknown } | null)?.id;
  if (typeof id === "string" && id.trim()) return id.trim();
  if (typeof id === "number" && Number.isFinite(id)) return String(Math.trunc(id));
  return null;
}

export type Graph = { ok: boolean; status: number; data: any };

export async function graph(
  url: string,
  o: { method?: "GET" | "POST"; token?: string; bearer?: boolean; body?: Record<string, unknown>; form?: boolean } = {},
): Promise<Graph> {
  const method = o.method ?? (o.body ? "POST" : "GET");
  const headers: Record<string, string> = {};
  let target = url;
  let body: string | undefined;
  if (o.token && o.bearer) headers.Authorization = `Bearer ${o.token}`;
  else if (o.token && method === "GET") target += `${url.includes("?") ? "&" : "?"}access_token=${encodeURIComponent(o.token)}`;
  if (method === "POST") {
    const b = { ...(o.body ?? {}) };
    if (o.token && !o.bearer) b.access_token = o.token;
    if (o.form) {
      headers["Content-Type"] = "application/x-www-form-urlencoded";
      const p = new URLSearchParams();
      for (const [k, v] of Object.entries(b)) {
        if (v !== undefined) p.set(k, typeof v === "string" ? v : typeof v === "object" ? JSON.stringify(v) : String(v));
      }
      body = p.toString();
    } else {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(b);
    }
  }
  const res = await fetch(target, { method, headers, body });
  return { ok: res.ok, status: res.status, data: await res.json().catch(() => ({})) };
}

export type ContainerApi = {
  label: string;
  base: string;
  userId: string;
  token: string;
  createPath: string;
  publishPath: string;
  statusField: "status" | "status_code";
  /** Instagram: Bearer header + JSON. Threads: access_token in a form body. */
  bearer: boolean;
  permalink(id: string): Promise<string | null>;
  /** Extras once the post is live. They never fail the publish; returns what went wrong, if anything. */
  afterPublish?(id: string): Promise<string | undefined>;
};

export type ContainerPlan = {
  /** Carousel items, created first. */
  children?: Record<string, unknown>[];
  main(childIds: string[]): Record<string, unknown>;
};

const MAX_POLLS = 120;
const POLL_MS = 5000;
/** Publish requests whose outcome we could not confirm before giving up. */
export const MAX_PUBLISH_ATTEMPTS = 3;
/** Pause before re-checking a container whose publish request had an unknown outcome. */
export const PUBLISH_RECHECK_MS = 30_000;

/** `pub` counts publish requests already sent for the main container `id`. */
type ContainerState = { phase?: "children" | "main"; ids?: string[]; id?: string; n?: number; pub?: number };

export type ContainerStatus = "ready" | "pending" | { error: string; reconnect?: boolean };

export function readStatus(label: string, field: "status" | "status_code", g: Graph): ContainerStatus {
  if (!g.ok) {
    const f = mapMetaError(g.status, g.data);
    if (f.reconnect) return { error: f.message, reconnect: true };
    return g.status === 404 ? { error: f.message } : "pending";
  }
  const s = g.data?.[field];
  if (s === "FINISHED" || s === "PUBLISHED") return "ready";
  if (s === "ERROR" || s === "EXPIRED") {
    // Threads explains itself in `error_message`, Instagram in `status`.
    const raw = field === "status" ? g.data?.error_message : g.data?.status;
    const detail = typeof raw === "string" ? raw.trim() : "";
    return {
      error:
        s === "EXPIRED"
          ? `${label} media container expired. Try again.`
          : `${label} could not process the media${detail ? `: ${detail}` : ". Check the file format and try again."}`,
    };
  }
  return "pending";
}

/**
 * One alarm run of the container flow: create (children ->) container, poll,
 * publish. Each call does bounded work and returns `wait` to be resumed.
 *
 * The publish request has no idempotency key, so a publish whose outcome is unknown
 * (5xx, rate limit, network error, 2xx without an id) never goes back to the runner as a
 * retryable error: the runner would start over with new containers and could post twice.
 * It waits and re-checks the same container instead. PUBLISHED means the earlier request
 * landed; FINISHED means it did not, and publishing that same container again is safe.
 */
export async function containerStep(api: ContainerApi, plan: ContainerPlan, raw: Record<string, unknown>): Promise<StepResult> {
  const st = raw as ContainerState;
  const n = st.n ?? 0;
  const create = (body: Record<string, unknown>) =>
    graph(`${api.base}/${api.userId}/${api.createPath}`, { token: api.token, bearer: api.bearer, body, form: !api.bearer });
  const status = (id: string) => graph(`${api.base}/${id}?fields=${api.statusField === "status" ? "status,error_message" : "status_code,status"}`, { token: api.token, bearer: api.bearer });
  const waitOrTimeout = (state: ContainerState): StepResult =>
    n >= MAX_POLLS
      ? { kind: "error", message: `${api.label} media did not become ready in time. Try a smaller file, or try again.`, retryable: false }
      : { kind: "wait", afterMs: POLL_MS, state: { ...state, n: n + 1 } };
  const unconfirmed = (id: string, pub: number, why: string): StepResult =>
    pub >= MAX_PUBLISH_ATTEMPTS
      ? {
          kind: "error",
          message: `${api.label} did not confirm the post (${why}). It may have been published: check your profile before retrying, so it isn't posted twice.`,
          retryable: false,
        }
      : { kind: "wait", afterMs: PUBLISH_RECHECK_MS * pub, state: { phase: "main", id, n: 0, pub } };
  let publishing: { id: string; pub: number } | null = null;
  /** Keep checking the container; one that may already be published ends as unconfirmed, never as "try again". */
  const recheck = (): StepResult =>
    st.pub && n >= MAX_POLLS ? unconfirmed(st.id!, MAX_PUBLISH_ATTEMPTS, "its status could not be read") : waitOrTimeout(st);
  try {
    const startMain = async (childIds: string[]): Promise<StepResult> => {
      const r = await create(plan.main(childIds));
      const id = parseId(r.data);
      if (!r.ok || !id) return failFrom(r.status, r.data, `${api.label} container creation failed`);
      return { kind: "wait", afterMs: 3000, state: { phase: "main", id, n: 0 } };
    };

    if (!st.phase) {
      if (!plan.children?.length) return await startMain([]);
      const ids: string[] = [];
      for (const body of plan.children) {
        const r = await create(body);
        const id = parseId(r.data);
        if (!r.ok || !id) return failFrom(r.status, r.data, `${api.label} rejected a carousel item. Nothing was posted.`);
        ids.push(id);
      }
      return { kind: "wait", afterMs: POLL_MS, state: { phase: "children", ids, n: 0 } };
    }

    if (st.phase === "children") {
      const ids = st.ids ?? [];
      let pending = false;
      for (const id of ids) {
        const s = readStatus(api.label, api.statusField, await status(id));
        if (typeof s === "object") return { kind: "error", message: s.error, retryable: false, reconnect: s.reconnect };
        if (s === "pending") pending = true;
      }
      return pending ? waitOrTimeout(st) : await startMain(ids);
    }

    const id = st.id!;
    const pub = st.pub ?? 0;
    const g = await status(id);
    if (g.ok && g.data?.[api.statusField] === "PUBLISHED") {
      // An earlier publish request landed but its response was lost. The container id is all we have.
      const url = await api.permalink(id).catch(() => null);
      return { kind: "done", platformPostId: id, url };
    }
    const s = readStatus(api.label, api.statusField, g);
    if (typeof s === "object") {
      // After an unconfirmed publish the post may be live: say so, or a retry posts it twice.
      const message = pub ? (unconfirmed(id, MAX_PUBLISH_ATTEMPTS, s.error) as { message: string }).message : s.error;
      return { kind: "error", message, retryable: false, reconnect: s.reconnect };
    }
    if (s === "pending") return recheck();

    publishing = { id, pub: pub + 1 };
    const p = await graph(`${api.base}/${api.userId}/${api.publishPath}`, {
      token: api.token,
      bearer: api.bearer,
      body: { creation_id: id },
      form: !api.bearer,
    });
    const postId = parseId(p.data);
    if (!p.ok || !postId) {
      const f = mapMetaError(p.status, p.data, `${api.label} publish failed`);
      // A definite refusal (bad request, permissions, dead token) is final; anything else may have landed.
      if (p.ok || f.retryable) return unconfirmed(id, publishing.pub, p.ok ? "no post id in the response" : f.message);
      return { kind: "error", ...f };
    }
    const url = await api.permalink(postId).catch(() => null);
    const warning = await api.afterPublish?.(postId).catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
    return { kind: "done", platformPostId: postId, url, ...(warning ? { warning } : {}) };
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    // The publish request may have reached Meta: re-check the same container rather than start over.
    if (publishing) return unconfirmed(publishing.id, publishing.pub, why);
    // Once the main container exists only that one may be published: this object may have been restarted
    // while its publish request was out, before that was saved. A new container could be a second post.
    if (st.phase === "main") return recheck();
    return { kind: "error", message: why, retryable: true };
  }
}

/** Refresh window for Threads and Instagram long-lived (60-day) tokens. */
export const META_REFRESH_AHEAD_MS = 30 * 24 * 60 * 60 * 1000;
