# Personal Team renewal on a Mac

`scripts/renew-personal-ios.py` maintains an existing Codex Pocket developer installation. It keeps a local copy of the known app build and renews its signing profile through Xcode. The exact same bundle ID, signing team, certificate, and entitlements are checked before any in-place update. The helper creates no backups of phone data, and it never uninstalls the app.

On a Mac already signed into Xcode, run the following with the exact signed build last installed on the phone:

```sh
/usr/bin/python3 scripts/renew-personal-ios.py prepare --app /path/to/CodexPocket.app --team TEAM_ID --device DEVICE_UDID
/usr/bin/python3 scripts/renew-personal-ios.py run --now   # optional in-place test
/usr/bin/python3 scripts/renew-personal-ios.py enable
```

The LaunchAgent checks every 15 minutes while the Mac user session is available and looks for a longer profile in the last two days. It can obtain and cache the new profile while the phone is offline. It then queries the installed app on the paired device directly and retries if Xcode cannot reach it. Run the repository helper with `enable` again to update the installed helper and schedule. Rebuilding alone can reuse the previous profile; check the embedded expiration before deploying a build. Network installs need an already paired iPhone and Wi-Fi with IPv6 on the same network. USB also works. macOS or Xcode may require the user to sign in again; iOS may require the phone to be unlocked.

Status and log:

```sh
/usr/bin/python3 "$HOME/Library/Application Support/Codex Pocket Signing/renew.py" status
tail "$HOME/Library/Application Support/Codex Pocket Signing/renew.log"
```

If a different build is installed on the phone, the agent stops rather than replacing it with the old pinned build. To reconfigure, unload the agent first and move its local state and launch property list aside, then prepare the newly installed signed build. Leave the iPhone app installed.

```sh
launchctl bootout "gui/$(id -u)/dev.codexpocket.personal-renewal"
```
