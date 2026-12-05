# AI-extension Agent Instructions

## Agent Quick Card

- **Official entry**: repository root `manifest.json` + `background-loader.js`; this is a Manifest V3 unpacked extension.
- **Build**: none. After editing, reload the unpacked extension from `chrome://extensions` or `edge://extensions`.
- **Tests**: run `node --test --test-concurrency=1 bookmarks/tests/classifier.test.js bookmarks/tests/page-inspector.test.js bookmarks/tests/worker-automation.test.js bookmarks/tests/browser-port-recovery.test.js bookmarks/tests/browser-render.test.js darkling/tests/dark-mode-regression.test.js translate/tests/engine-stream.test.js translate/tests/page-format.e2e.test.js translate/tests/summary.e2e.test.js translate/tests/blocked-sites.test.js sync/tests/config-sync.test.js sync/tests/sync-service.test.js sync/tests/sync.e2e.test.js update/tests/update-rules.test.js update/tests/update-service.test.js update/tests/update.e2e.test.js`.
- **Main areas**: `translate/` for translation, subtitles, summaries, settings, and model routing; `bookmarks/` for bookmark automation; `darkling/` for dark mode; `sync/` for cloud configuration sync; `update/` for release checking and download.
- **Generated/local**: `dist/`, `node_modules/`, browser profiles, screenshots, and test captures are not source.
- **Search skip**: `dist/`, `node_modules/`, `.git/`, and generated browser data.
- **Data boundary**: API keys and page text stay in browser storage or the configured model endpoint; never add secrets or captured user data to the repository. Cloud sync writes configuration to `chrome.storage.sync` only while the user turns it on, and API keys travel only while that option is on.
- **UI verification**: reload the unpacked extension and verify the relevant extension page or injected page behavior; a unit test alone does not prove browser UI behavior.
- **Release**: bump `manifest.json`, run Tests, archive runtime entries only (`_locales/`, `background-loader.js`, `bookmarks/`, `darkling/`, `images/`, `launch.*`, `manifest.json`, `sync/`, `translate/`, `update/`) as `AI-extension-vX.Y.Z.zip`, then create a GitHub Release with its SHA-256. The asset must be named `AI-extension-vX.Y.Z.zip` and the tag `vX.Y.Z`, because the update check only offers a release that carries exactly that asset.

## Current boundaries

The project has no packaging step and no project-owned server. Preserve the existing permissions, model routing, bookmark preview-before-change behavior, and opt-in dark mode defaults.

## Config sync

- `sync/config-sync.js` holds the rules and touches no browser API; `sync/sync-service.js` runs in the service worker and is loaded last by `background-loader.js`.
- Only `translateSettings`, `bookmarkSettings`, `enabled` and `blacklist` travel. Caches, session ids, run logs and the Darkling `cid` stay local.
- A configuration written straight to `storage.local` has to reach the modules that cache it: Darkling through `self.__darklingReload()` (a `reload` action added to the engine), bookmarks through an empty `settings` patch on the `codex-bookmarks` port. Removing either hook makes a module write its stale copy back over the synced one.

## Update check

- `update/update-rules.js` holds the rules and touches no browser API; `update/update-service.js` runs in the service worker. The settings page loads the rules file too, for `isNewerVersion`.
- The check reads `https://api.github.com/repos/EDwinpzy/AI-extension/releases` and only offers a release whose asset is named `AI-extension-vX.Y.Z.zip`. Drafts, prereleases and releases without that asset are skipped.
- The download is compared against the `digest` the release asset carries. A mismatch is refused and nothing is saved; a release with no digest is downloaded and reported as not verified, never as verified.
- Installing is not automated and cannot be: an unpacked extension is only replaced from the extension page. The flow ends at the download and says so.
