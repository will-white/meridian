import { promptInstall, useInstallState } from "../../lib/install.js";
import { Card } from "../ui.js";

/** How to put Meridian on a phone's home screen or a desktop; nothing once it runs as an installed app. */
export function InstallCard() {
  const state = useInstallState();
  if (state === "installed") return null;
  return (
    <Card title="Install">
      <div className="settings-fields">
        {state === "prompt" && (
          <div className="row wrap">
            <button type="button" onClick={() => void promptInstall()}>
              Install Meridian
            </button>
          </div>
        )}
        {state === "ios" && <p className="settings-note">In Safari: Share, then Add to Home Screen.</p>}
        {state === "manual" && (
          <p className="settings-note">Use your browser's menu, "Install" or "Add to Home Screen". If it offers neither, the browser cannot install apps or does not trust this server's certificate yet (see the README, "Install the app").</p>
        )}
        <p className="muted small settings-note">Meridian then opens in its own window. It keeps no figures on the device, so it needs the home network or Tailscale to show anything.</p>
      </div>
    </Card>
  );
}
