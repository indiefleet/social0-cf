import type { StepResult } from "./types";

/**
 * Graph API version for Facebook and Instagram. Each version lives about two
 * years (https://developers.facebook.com/docs/graph-api/changelog/versions);
 * v21.0 expires 2027-01-21.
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

export function failFrom(status: number, data: unknown, fallback?: string): StepResult {
  return { kind: "error", ...mapMetaError(status, data, fallback) };
}

/**
 * Failure of a request that makes a post go live. A 5xx can arrive after Meta
 * already created the post, and the runner restarts from scratch on retry, so
 * only explicit throttling (a 4xx that says nothing was done) stays retryable.
 */
export function publishFailFrom(status: number, data: unknown, fallback?: string): StepResult {
  const f = mapMetaError(status, data, fallback);
  if (status < 500) return { kind: "error", ...f };
  return { kind: "error", message: `${f.message}. It may have been posted anyway: check before retrying.`, retryable: false, reconnect: f.reconnect };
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
  /**
   * Publishing an already PUBLISHED container again returns the existing post id
   * instead of posting twice (documented for Threads). Without it, a PUBLISHED
   * container found after a lost publish response is reported as done by container id.
   */
  republishReturnsExisting: boolean;
  permalink(id: string): Promise<string | null>;
  /** Profile URL for when the post id is unknown. */
  profileUrl(): string | null;
  /** Best-effort extras once the post is live (never fails the publish). */
  afterPublish?(id: string): Promise<unknown>;
};

export type ContainerPlan = {
  /** Carousel items, created first. */
  children?: Record<string, unknown>[];
  main(childIds: string[]): Record<string, unknown>;
};

/** Polls back off from 5 s to 30 s: about 19 minutes in all (Meta suggests polling about once a minute). */
export const MAX_POLLS = 40;
export const pollDelay = (n: number) => Math.min(5000 * (n + 1), 30_000);
/** Publish attempts on one container before giving up (each re-checks the container first). */
const MAX_PUBLISH_TRIES = 3;
const PUBLISH_RETRY_MS = 60_000;

type ContainerState = {
  phase?: "children" | "main";
  ids?: string[];
  /** Carousel items already FINISHED (not polled again). */
  ready?: string[];
  id?: string;
  n?: number;
  /** Publish attempts that failed without a clear "not posted" answer. */
  tries?: number;
};

export type ContainerStatus = "ready" | "published" | "pending" | { error: string };

export function readStatus(label: string, field: "status" | "status_code", g: Graph): ContainerStatus {
  if (!g.ok) {
    // Keep polling through transient failures; anything else will not fix itself.
    const f = mapMetaError(g.status, g.data);
    return f.retryable ? "pending" : { error: f.message };
  }
  const s = g.data?.[field];
  if (s === "FINISHED") return "ready";
  if (s === "PUBLISHED") return "published";
  if (s === "ERROR" || s === "EXPIRED") {
    const detail = typeof g.data?.error_message === "string" ? g.data.error_message.trim() : "";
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
 * Once a publish request has been sent, this never returns a retryable error:
 * the runner would restart with fresh containers and could post twice. A
 * transient publish failure instead re-checks the same container and, only if
 * it is not yet published, publishes it again.
 */
export async function containerStep(api: ContainerApi, plan: ContainerPlan, raw: Record<string, unknown>): Promise<StepResult> {
  const st = raw as ContainerState;
  const n = st.n ?? 0;
  const create = (body: Record<string, unknown>) =>
    graph(`${api.base}/${api.userId}/${api.createPath}`, { token: api.token, bearer: api.bearer, body, form: !api.bearer });
  const status = (id: string) => graph(`${api.base}/${id}?fields=${api.statusField},error_message`, { token: api.token, bearer: api.bearer });
  const waitOrTimeout = (state: ContainerState): StepResult =>
    n >= MAX_POLLS
      ? { kind: "error", message: `${api.label} media did not become ready in time. Try a smaller file, or try again.`, retryable: false }
      : { kind: "wait", afterMs: pollDelay(n), state: { ...state, n: n + 1 } };

  const finish = async (postId: string): Promise<StepResult> => {
    const url = await api.permalink(postId).catch(() => null);
    await api.afterPublish?.(postId).catch(() => {});
    return { kind: "done", platformPostId: postId, url };
  };

  const publish = async (id: string): Promise<StepResult> => {
    const tries = st.tries ?? 0;
    const again = (): StepResult =>
      tries + 1 >= MAX_PUBLISH_TRIES
        ? {
            kind: "error",
            message: `${api.label} did not confirm the post. Check your profile before retrying: it may have been posted.`,
            retryable: false,
          }
        : { kind: "wait", afterMs: PUBLISH_RETRY_MS, state: { phase: "main", id, n: 0, tries: tries + 1 } };
    let p: Graph;
    try {
      p = await graph(`${api.base}/${api.userId}/${api.publishPath}`, {
        token: api.token,
        bearer: api.bearer,
        body: { creation_id: id },
        form: !api.bearer,
      });
    } catch {
      return again();
    }
    const postId = parseId(p.data);
    if (p.ok && postId) return finish(postId);
    const f = mapMetaError(p.status, p.data, `${api.label} publish failed`);
    if (f.retryable) return again();
    return { kind: "error", ...f, retryable: false };
  };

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
      return { kind: "wait", afterMs: pollDelay(0), state: { phase: "children", ids, ready: [], n: 0 } };
    }

    if (st.phase === "children") {
      const ids = st.ids ?? [];
      const ready = new Set(st.ready ?? []);
      for (const id of ids) {
        if (ready.has(id)) continue;
        const s = readStatus(api.label, api.statusField, await status(id));
        if (typeof s === "object") return { kind: "error", message: s.error, retryable: false };
        if (s !== "pending") ready.add(id);
      }
      return ready.size < ids.length ? waitOrTimeout({ ...st, ready: [...ready] }) : await startMain(ids);
    }

    const id = st.id!;
    const s = readStatus(api.label, api.statusField, await status(id));
    if (typeof s === "object") return { kind: "error", message: s.error, retryable: false };
    if (s === "pending") return waitOrTimeout(st);
    if (s === "published" && !api.republishReturnsExisting) {
      // An earlier publish went through but its answer was lost; the post id is not recoverable from the container.
      return { kind: "done", platformPostId: `container:${id}`, url: api.profileUrl() };
    }
    return await publish(id);
  } catch (e) {
    // Only reached before any publish request (publish() handles its own failures).
    return { kind: "error", message: e instanceof Error ? e.message : String(e), retryable: true };
  }
}
