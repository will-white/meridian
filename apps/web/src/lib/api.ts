export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code?: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** `ApiError.status` of a request that got no answer (no network, the server is down, the connection dropped). */
export const NETWORK_ERROR_STATUS = 0;

/** `ApiError.code` of a 502, 503 or 504 without the API's JSON body: the proxy could not reach the API. */
export const GATEWAY_CODE = "gateway";

/**
 * What a person reads when a request never reached Meridian. The browser's own text ("Failed to
 * fetch", Safari's "Load failed", Firefox's "NetworkError when attempting to fetch resource.")
 * says nothing about what happened or what to do (audit b8-web-layout-13). A read is repeated by
 * the app until it is answered (lib/recovery.ts); a change is never sent twice, so its message
 * says what that means.
 */
export const NETWORK_ERROR_MESSAGE = "Can't reach Meridian. Check that you are on the home network or connected to Tailscale. The app tries again on its own.";
export const NETWORK_CHANGE_MESSAGE = "Can't reach Meridian. Check that you are on the home network or connected to Tailscale, then try again; what you just did may not have been saved.";

/** A 502, 503 or 504 without the API's JSON body comes from the proxy: the API is restarting or down. */
const GATEWAY_MESSAGE = "Meridian is not answering right now (it may be restarting). The app tries again on its own.";
const GATEWAY_CHANGE_MESSAGE = "Meridian is not answering right now (it may be restarting). Try again in a moment; what you just did may not have been saved.";

/** `ApiError.code` of the API's own 503 while its database is away: the API is up, and nothing it is asked can be answered. */
export const DATABASE_CODE = "database_unavailable";

/** The connection dropped, or something between the browser and the API answered in its place. */
const UNREADABLE_MESSAGE = "The answer from Meridian could not be read.";

type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export interface ApiOptions {
  method?: Method;
  body?: unknown;
  signal?: AbortSignal;
  /** A request that only reads although it is not a GET (a preview's POST): it is repeated like one, and its errors say so. */
  read?: boolean;
  /**
   * Give the request up as a network failure after this long. A GET has `GET_TIMEOUT_MS` unless it
   * says otherwise; a request with a body has none, because a change may still be at work.
   */
  timeoutMs?: number;
}

/**
 * How long a GET may take. Where packets are dropped instead of refused, as for a home address on
 * a foreign network, a browser waits over two minutes before it reports a failure.
 */
export const GET_TIMEOUT_MS = 30_000;

/** `ApiError.code` of a request given up after its time limit; its status is `NETWORK_ERROR_STATUS`. */
export const TIMEOUT_CODE = "timeout";

/** Nothing can be answered for now: no connection, a proxy that could not reach the API, or an API without its database. */
export function isUnreachable(error: unknown): boolean {
  return error instanceof ApiError && (error.status === NETWORK_ERROR_STATUS || error.code === GATEWAY_CODE || error.code === DATABASE_CODE);
}

/** An error that says nothing about the request itself: the API did not answer, or failed (a 5xx, e.g. while its database restarts). */
export function isTransient(error: unknown): boolean {
  return error instanceof ApiError && (error.status === NETWORK_ERROR_STATUS || error.status >= 500);
}

export async function api<T>(path: string, options: ApiOptions = {}): Promise<T> {
  const method = options.method ?? "GET";
  const limit = options.timeoutMs ?? (method === "GET" ? GET_TIMEOUT_MS : undefined);
  if (limit === undefined) return send(path, options, method, options.signal ?? null, () => false);
  // Both ends of the request, the caller's cancellation and the limit, in one signal (AbortSignal.any is missing in older Safari).
  const controller = new AbortController();
  let timedOut = false;
  const cancel = () => controller.abort(options.signal?.reason);
  if (options.signal?.aborted) cancel();
  options.signal?.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, limit);
  try {
    return await send<T>(path, options, method, controller.signal, () => timedOut);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", cancel);
  }
}

async function send<T>(path: string, options: ApiOptions, method: Method, signal: AbortSignal | null, timedOut: () => boolean): Promise<T> {
  const read = options.read ?? method === "GET";
  const init: RequestInit = { method, credentials: "same-origin", signal };
  if (options.body !== undefined) {
    init.headers = { "content-type": "application/json" };
    init.body = JSON.stringify(options.body);
  }
  // A cancelled request stays a cancellation, which TanStack Query tells apart from a failure.
  const cancelled = (error: unknown) => !timedOut() && (signal?.aborted || (error instanceof DOMException && error.name === "AbortError"));
  const unreachable = () => new ApiError(NETWORK_ERROR_STATUS, read ? NETWORK_ERROR_MESSAGE : NETWORK_CHANGE_MESSAGE, timedOut() ? TIMEOUT_CODE : "network");
  let res: Response;
  try {
    res = await fetch(`/api${path}`, init);
  } catch (error) {
    if (cancelled(error)) throw error;
    throw unreachable();
  }
  if (!res.ok) {
    let message = `Request failed (${res.status})`;
    let code: string | undefined;
    if (res.status === 502 || res.status === 503 || res.status === 504) {
      message = read ? GATEWAY_MESSAGE : GATEWAY_CHANGE_MESSAGE;
      code = GATEWAY_CODE;
    }
    try {
      const data = (await res.json()) as { error?: string; code?: string };
      if (data.error) {
        message = data.error;
        code = data.code;
        if (code === DATABASE_CODE) message += read ? " The app tries again on its own." : " Try again in a moment; what you just did may not have been saved.";
      }
    } catch (error) {
      if (cancelled(error)) throw error;
      // keep the default message
    }
    throw new ApiError(res.status, message, code);
  }
  if (res.status === 204) return undefined as T;
  try {
    return (await res.json()) as T;
  } catch (error) {
    if (cancelled(error)) throw error;
    // A SyntaxError is a whole answer that is not JSON; anything else is a connection lost halfway through the body.
    if (error instanceof SyntaxError) throw new ApiError(res.status, UNREADABLE_MESSAGE, "unreadable");
    throw unreachable();
  }
}

/**
 * The retry policy of every query: a request that got no answer, or a 5xx, is tried twice more;
 * an answer that refuses the request (4xx) is final.
 */
export function shouldRetry(failureCount: number, error: unknown): boolean {
  if (failureCount >= 2) return false;
  if (!(error instanceof ApiError)) return true;
  return isTransient(error) || error.code === "unreadable";
}

export function query(params: Record<string, string | number | boolean | undefined>): string {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== "") q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : "";
}
