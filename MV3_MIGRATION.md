# Manifest V3 migration notes

Chrome and other Chromium browsers no longer load Manifest V2 extensions, so this fork
ships a Manifest V3 build.

## Installing (Chromium browsers)

1. Download `libredirect-<version>-chromium.zip` from the **Releases** page (check it against `SHA256SUMS.txt`).
2. Unzip it into a folder that you keep (Chrome loads the extension from there).
3. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked** and select the folder.

Building yourself: `pnpm install && pnpm run html`, then load `src/` as an unpacked extension.

## Releasing

Bump `version` in `src/manifest.json`, merge, then push a matching tag:

```
git tag v3.6.0 && git push origin v3.6.0
```

The `Release` workflow builds the pages, zips the extension and creates the GitHub release.
It can also be started manually (Actions -> Release -> Run workflow) to get the zip as an artifact.

## What changed

- `manifest_version` 3, `browser_action` -> `action`, `host_permissions`, background page -> service worker.
- The blocking `webRequest` listener is gone (MV3 does not allow it). Redirects now use `webNavigation`:
  - top-level navigations are redirected in `onBeforeNavigate`;
  - embedded frames and server-redirect targets are replaced after they commit (`onCommitted`).
- Per-tab state (bypass / always redirect) is kept in `storage.session`, because the service worker is stopped when idle.
- Clipboard access goes through an offscreen document (`src/pages/offscreen`).
- `src/pages/background/sw-shim.js` lets the unchanged `utils.js` / `services.js` run in a service worker
  (no `window`, no synchronous XHR). The Google Maps -> OpenStreetMap geocoding lookups are fetched asynchronously.
- `update_url` was removed so the extension is not replaced by upstream's Manifest V2 builds.

## Known differences / limitations

- **Images are no longer redirected.** The old code also rewrote `image` sub-requests (for example `i.redd.it`);
  that needs a blocking request hook, which MV3 does not have.
- **Frames are loaded briefly before they are replaced**, so an embedded YouTube player may flash.
- **"Block unsupported URLs"** replaces the page with `about:blank` instead of cancelling the request.
- `webNavigation` does not report who started a navigation, so the page currently shown in the tab (or the tab that
  opened the new one) is treated as the origin. Typing a URL in the address bar while on an instance page is
  therefore treated like clicking a link on it, and the tab is bypassed.
- Firefox is not covered by this manifest (it has no `background.service_worker`). Use the Mozilla Add-ons release there.
- This build was written without access to a browser. Please test it and report problems.
