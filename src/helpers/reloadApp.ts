/**
 * Full-app reload that works on every platform.
 *
 * On web (http/https) every URL keeps serving the app, so a plain
 * `location.reload()` is always safe. Packaged desktop loads dist/index.html
 * via `file://`, and the Router immediately rewrites the URL to the plain
 * route (`file:///`), dropping the document filename — a later
 * `location.reload()` would request the filesystem root and fail with
 * ERR_FILE_NOT_FOUND (white screen; reproduced live on the packaged app via
 * the language switch).
 *
 * `captureBootUrl()` snapshots the pristine document URL at boot (called
 * from main.ts before the Router's first navigate can rewrite it);
 * `reloadApp()` navigates back to that snapshot on desktop and keeps the
 * plain reload everywhere else. All full-page reload call sites go through
 * this helper — never call `window.location.reload()` directly.
 */

let bootUrl = '';

/** Snapshot the pristine document URL — call once from main.ts at boot. */
export function captureBootUrl(): void {
  bootUrl = window.location.href;
}

/** Reload the whole app on every platform (see module doc). */
export function reloadApp(): void {
  if (window.location.protocol === 'file:' && bootUrl) {
    window.location.assign(bootUrl);
  } else {
    window.location.reload();
  }
}
