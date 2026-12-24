import { focusManager, type Query, type QueryClient } from "@tanstack/react-query";
import { isTransient, isUnreachable } from "./api.js";
import { AUTH_KEY } from "./auth.js";

/** The waits between checks while the API does not answer; the last one repeats. */
export const RECOVERY_DELAYS_MS: readonly number[] = [2_000, 5_000, 10_000, 15_000];

const isStatusQuery = (query: Query): boolean => query.queryKey[0] === AUTH_KEY[0] && query.queryKey[1] === AUTH_KEY[1];

/**
 * Load again what failed once the API answers (audit b8-web-layout-13, second round). A query that
 * has used up its retries stays failed until the window regains focus, so after a restart of the
 * server the "Can't reach Meridian" notice, and every page that had not loaded, stayed as they
 * were on a screen nobody touched, although the message says the app tries again.
 *
 * While a query on screen has failed because the API did not answer (or the auth status has, for
 * any 5xx), the auth status is asked again after each of `delays`. When it answers, the notice
 * goes and the failed queries on screen are fetched again, and only those. If one of them fails
 * the same way (its own request times out at the proxy, say) the wait keeps growing instead of
 * starting over. Nothing is sent while the window is hidden; coming back to it checks at once.
 * Changes (mutations) are never repeated. Returns the stop function.
 */
export function watchRecovery(qc: QueryClient, delays: readonly number[] = RECOVERY_DELAYS_MS): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let attempt = 0;
  let checking = false;
  let stopped = false;
  const cache = qc.getQueryCache();

  const failed = (test: (error: unknown) => boolean): Query[] => cache.getAll().filter((q) => q.isActive() && q.state.status === "error" && test(q.state.error));
  const statusFailed = () => failed(isTransient).some(isStatusQuery);
  const needed = () => statusFailed() || failed(isUnreachable).length > 0;

  const schedule = () => {
    if (stopped || checking || timer !== undefined) return;
    if (!needed()) {
      attempt = 0;
      return;
    }
    const wait = delays[Math.min(attempt, delays.length - 1)] ?? 0;
    attempt++;
    timer = setTimeout(() => void check(), wait);
  };

  const check = async () => {
    timer = undefined;
    // Hidden: the focus listener below takes over.
    if (stopped || !focusManager.isFocused()) return;
    checking = true;
    try {
      // After an outage a 5xx of a page is part of it too; without one, a 5xx is that request's own failure and stays.
      const outage = statusFailed();
      await qc.refetchQueries({ queryKey: AUTH_KEY, exact: true });
      if (stopped || qc.getQueryState(AUTH_KEY)?.status === "error") return;
      const again = new Set(failed(outage ? isTransient : isUnreachable));
      await qc.refetchQueries({ predicate: (q) => again.has(q) });
    } finally {
      checking = false;
      schedule();
    }
  };

  const unsubscribeCache = cache.subscribe((event) => {
    if (event.type === "updated" && event.action.type === "error") schedule();
    // A page with a failed query was opened from the cache.
    else if (event.type === "observerAdded" && event.query.state.status === "error") schedule();
  });
  const unsubscribeFocus = focusManager.subscribe((focused) => {
    if (!focused || checking || !needed()) return;
    clearTimeout(timer);
    void check();
  });
  return () => {
    stopped = true;
    clearTimeout(timer);
    unsubscribeCache();
    unsubscribeFocus();
  };
}
