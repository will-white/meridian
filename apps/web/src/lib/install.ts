import { useSyncExternalStore } from "react";

/**
 * Installing the app (docs/design/phase-6/polish.md §3). Chromium fires `beforeinstallprompt` when
 * the page meets its criteria, once and early, so it is kept from the start of the app (main.tsx)
 * until Settings asks for it. Safari on iOS has no such event: there the way is the Share menu.
 */
interface InstallPromptEvent extends Event {
  prompt: () => Promise<{ outcome: "accepted" | "dismissed" }>;
}

/** `installed`: this window is the installed app, or the installation has just finished. */
export type InstallState = "installed" | "prompt" | "ios" | "manual";

let offer: InstallPromptEvent | null = null;
let installed = false;
const listeners = new Set<() => void>();
const changed = () => {
  for (const listener of listeners) listener();
};

/** Called once from main.tsx. Returns the stop function. */
export function watchInstall(target: EventTarget): () => void {
  const onOffer = (event: Event) => {
    // Without this Chrome on Android shows its own bar over the page; the address bar's icon stays.
    event.preventDefault();
    offer = event as InstallPromptEvent;
    changed();
  };
  const onInstalled = () => {
    offer = null;
    installed = true;
    changed();
  };
  target.addEventListener("beforeinstallprompt", onOffer);
  target.addEventListener("appinstalled", onInstalled);
  return () => {
    target.removeEventListener("beforeinstallprompt", onOffer);
    target.removeEventListener("appinstalled", onInstalled);
    offer = null;
    installed = false;
  };
}

/** Shows the browser's dialog. An offer can be used once; after a refusal the browser may make another. */
export async function promptInstall(): Promise<void> {
  const event = offer;
  if (!event) return;
  offer = null;
  await event.prompt().finally(changed);
}

/** iPhone and iPad; an iPad's Safari says it is a Mac, which has no touch screen. */
export function isIos(nav: Pick<Navigator, "userAgent" | "maxTouchPoints">): boolean {
  return /iPhone|iPad|iPod/.test(nav.userAgent) || (/Macintosh/.test(nav.userAgent) && nav.maxTouchPoints > 1);
}

function isStandalone(): boolean {
  return window.matchMedia("(display-mode: standalone)").matches || (navigator as { standalone?: boolean }).standalone === true;
}

export function installState(): InstallState {
  if (installed || isStandalone()) return "installed";
  if (offer) return "prompt";
  return isIos(navigator) ? "ios" : "manual";
}

export function useInstallState(): InstallState {
  return useSyncExternalStore(
    (listener) => {
      const standalone = window.matchMedia("(display-mode: standalone)");
      listeners.add(listener);
      standalone.addEventListener("change", listener);
      return () => {
        listeners.delete(listener);
        standalone.removeEventListener("change", listener);
      };
    },
    installState,
    () => "manual",
  );
}
