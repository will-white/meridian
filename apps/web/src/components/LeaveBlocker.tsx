import { useEffect, useRef } from "react";
import { useBlocker } from "react-router";
import { confirmLeave, hasUnsaved } from "../lib/unsavedGuard.js";

/**
 * Asks before the browser's Back or Forward leaves a page with unsaved edits. Links ask on the
 * click itself (lib/unsavedGuard.ts), and the app's own navigation after a save must not ask, so
 * only a history step ("POP") to another path is held.
 */
export function LeaveBlocker() {
  const blocker = useBlocker(({ currentLocation, nextLocation, historyAction }) => historyAction === "POP" && currentLocation.pathname !== nextLocation.pathname && hasUnsaved());
  const asked = useRef(false);
  useEffect(() => {
    if (blocker.state !== "blocked") {
      asked.current = false;
      return;
    }
    if (asked.current) return;
    asked.current = true;
    if (confirmLeave()) blocker.proceed();
    else blocker.reset();
  }, [blocker]);
  return null;
}
