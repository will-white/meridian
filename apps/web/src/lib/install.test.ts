import { afterEach, describe, expect, it, vi } from "vitest";
import { installState, isIos, promptInstall, watchInstall } from "./install.js";

const browser = (userAgent: string, { maxTouchPoints = 0, standalone = false } = {}) => {
  vi.stubGlobal("navigator", { userAgent, maxTouchPoints });
  vi.stubGlobal("window", { matchMedia: () => ({ matches: standalone }) });
};
const CHROME = "Mozilla/5.0 (Linux; Android 15) AppleWebKit/537.36 Chrome/140.0 Mobile Safari/537.36";
const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1";
const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15";

let stop: (() => void) | undefined;
afterEach(() => {
  stop?.();
  stop = undefined;
  vi.unstubAllGlobals();
});

describe("installing the app", () => {
  it("offers the browser's prompt once it is made, uses it once, and is done when the app is installed", async () => {
    browser(CHROME);
    const page = new EventTarget();
    stop = watchInstall(page);
    expect(installState()).toBe("manual");
    const prompt = vi.fn(async () => ({ outcome: "dismissed" }));
    const event = Object.assign(new Event("beforeinstallprompt", { cancelable: true }), { prompt });
    page.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(installState()).toBe("prompt");
    await promptInstall();
    await promptInstall();
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(installState()).toBe("manual");
    page.dispatchEvent(new Event("appinstalled"));
    expect(installState()).toBe("installed");
  });

  it("shows the Share menu's way on an iPhone or iPad, and nothing inside the installed app", () => {
    browser(IPHONE, { maxTouchPoints: 5 });
    expect(installState()).toBe("ios");
    // An iPad says it is a Mac; a Mac has no touch points.
    expect(isIos({ userAgent: MAC, maxTouchPoints: 5 })).toBe(true);
    expect(isIos({ userAgent: MAC, maxTouchPoints: 0 })).toBe(false);
    browser(IPHONE, { maxTouchPoints: 5, standalone: true });
    expect(installState()).toBe("installed");
  });
});
