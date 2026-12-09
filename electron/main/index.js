/**
 * Electron Main Process
 * Electron Main Process — app lifecycle, window, shortcuts, deep links, IPC.
 */

import { app, BrowserWindow, globalShortcut, ipcMain, screen, session, shell } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerKeySignerHandlers } from './key-signer.js';
import { registerFileSystemHandlers } from './file-system.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const isDev = !app.isPackaged;

// Disable GPU process — saves 50-150 MB for a text-heavy app
app.disableHardwareAcceleration();

// Sound events (docs/todos/sound-events.md): the renderer loads the
// one-shot/drone buffers from public/sounds/ via XHR on the packaged app
// (the page loads via file://, and Chromium blocks file:// subresources
// from a file:// origin without this switch — dev mode is unaffected, it
// runs on http://localhost:3000).
app.commandLine.appendSwitch('allow-file-access-from-files');

let mainWindow = null;
let forceQuit = false;

// ── Single Instance Lock ──

const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
}

app.on('second-instance', (_event, commandLine) => {
  // Deep link from second instance (Linux)
  const url = commandLine.find(arg => arg.startsWith('nostr:'));
  if (url && mainWindow) {
    mainWindow.webContents.send('deep-link', url);
  }
  // Focus existing window
  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  }
});

// ── Deep Link Protocol ──

app.setAsDefaultProtocolClient('nostr');

// macOS: deep link via open-url event
app.on('open-url', (event, url) => {
  event.preventDefault();
  if (mainWindow) {
    mainWindow.webContents.send('deep-link', url);
  }
});

// ── App Lifecycle ──

app.whenReady().then(() => {
  // Register IPC handlers before creating window
  registerKeySignerHandlers();
  registerFileSystemHandlers();
  registerAppHandlers();
  registerGifHandler();

  // CSP — 'unsafe-eval' required by NDK's tseep event emitter (uses new Function())
  // Dev mode additionally needs ws: for Vite HMR
  const connectSrc = isDev
    ? " connect-src 'self' wss: ws: https: http://localhost:*;"
    : " connect-src 'self' wss: https:;";

  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [
          "default-src 'self';" +
          " script-src 'self' 'unsafe-eval';" +
          " style-src 'self' 'unsafe-inline';" +
          connectSrc +
          " img-src 'self' https: data: blob:;" +
          " media-src 'self' https: blob:;" +
          " font-src 'self';" +
          " worker-src 'self' blob:;" +
          // blob: is required by the EPUB reader (foliate-js renders book
          // sections in a blob: iframe — docs/todos/epub-reader.md)
          " frame-src https://www.youtube.com https://youtube.com blob:"
        ],
      },
    });
  });

  createWindow();

  // Periodic Blink cache clearing — decoded images accumulate unbounded in SPAs
  setInterval(() => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.executeJavaScript('window.__electronClearCache && window.__electronClearCache()');
    }
  }, 10 * 60 * 1000); // Every 10 minutes

  // Global Shortcuts (Super+Enter, Super+K, Super+Left, Super+Right)
  globalShortcut.register('CommandOrControl+Return', () => {
    mainWindow?.webContents.send('global-shortcut', 'search');
  });
  globalShortcut.register('CommandOrControl+K', () => {
    mainWindow?.webContents.send('global-shortcut', 'search-alt');
  });
  globalShortcut.register('CommandOrControl+Left', () => {
    mainWindow?.webContents.send('global-shortcut', 'navigate-back');
  });
  globalShortcut.register('CommandOrControl+Right', () => {
    mainWindow?.webContents.send('global-shortcut', 'navigate-forward');
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

// macOS: dock click → restore window. `activate` can fire BEFORE app ready
// (cold start via dock click or nostr: link) — creating a BrowserWindow then
// throws "Cannot create BrowserWindow before app is ready" (reported: ss4).
// Defer to whenReady in that case; the module-level whenReady handler above
// registered first, so its createWindow runs before this one and the
// mainWindow check below prevents a second window.
app.on('activate', () => {
  const restoreOrCreate = () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    } else {
      createWindow();
    }
  };
  if (app.isReady()) {
    restoreOrCreate();
  } else {
    void app.whenReady().then(restoreOrCreate);
  }
});

app.on('before-quit', () => {
  forceQuit = true;
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
});

// ── Window Creation ──

function createWindow() {
  const preloadPath = path.join(__dirname, '..', 'preload.cjs');

  mainWindow = new BrowserWindow({
    width: 1400,
    height: 1200,
    minWidth: 1200,
    minHeight: 800,
    title: 'NoorNote',
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false, // Required for preload to access Node.js APIs
    },
  });

  // No custom User-Agent: the Electron default UA already carries the app
  // identity (NoorNote/<version> as a token) inside a browser-shaped string.
  // A bare `NoorNote/<version>` UA has no browser tokens — YouTube answers
  // embedded players with the "sign in" bot wall (reported by users) and any
  // other UA-sniffing site misbehaves.

  // macOS: minimize on window close button, but allow CMD+Q / Menu > Quit
  mainWindow.on('close', (event) => {
    if (process.platform === 'darwin' && !forceQuit) {
      event.preventDefault();
      mainWindow.minimize();
    }
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  // Load content
  if (isDev) {
    mainWindow.loadURL('http://localhost:3000');

    // Dev mode window sizing
    const devMode = process.env.ELECTRON_DEV_MODE || 'wide';
    if (devMode === 'wide') {
      const display = screen.getPrimaryDisplay();
      const { width: screenW } = display.workAreaSize;
      mainWindow.setSize(Math.min(screenW - 50, 1800), 1200);
      mainWindow.center();
    }

    mainWindow.webContents.openDevTools();
  } else {
    mainWindow.loadFile(path.join(__dirname, '..', '..', 'dist', 'index.html'));
  }
}

// ── App-Level IPC Handlers ──

function registerAppHandlers() {
  ipcMain.handle('shell:open-external', async (_event, url) => {
    await shell.openExternal(url);
  });

  ipcMain.handle('window:set-badge-count', async (_event, count) => {
    app.setBadgeCount(count);
  });

  ipcMain.handle('window:get-size', async () => {
    if (!mainWindow) return [0, 0];
    return mainWindow.getSize();
  });

  ipcMain.handle('window:set-size', async (_event, width, height) => {
    if (mainWindow) {
      mainWindow.setSize(width, height);
    }
  });

  ipcMain.handle('app:get-version', async () => {
    return app.getVersion();
  });
}

// ── GIF Search (gifs.nostr.build) ──
// The renderer's origin is file:// in production, which the GIF API can never
// admit — so the request runs HERE (no Origin header) with the API key.
// Key source: GNB_API_KEY env (GitHub release builds) or
// ~/.noornote/nostrbuild-gif-key (local dev). Never hardcoded, never sent to
// the renderer.

const GIF_API_PREFIX = 'https://gifs.nostr.build/api/v1/';
let gifApiKeyCache = null;

function resolveGifApiKey() {
  if (gifApiKeyCache !== null) return gifApiKeyCache;
  if (process.env.GNB_API_KEY) {
    gifApiKeyCache = process.env.GNB_API_KEY.trim();
    return gifApiKeyCache;
  }
  // 1) Packaged release builds: CI writes electron/gif-api-key.json next to
  //    this file (never committed). 2) Local dev: the shared key file.
  try {
    const packaged = JSON.parse(
      fs.readFileSync(path.join(__dirname, 'gif-api-key.json'), 'utf8')
    );
    if (typeof packaged.key === 'string' && packaged.key) {
      gifApiKeyCache = packaged.key;
      return gifApiKeyCache;
    }
  } catch {
    // not packaged or file absent — fall through
  }
  try {
    const keyPath = path.join(app.getPath('home'), '.noornote', 'nostrbuild-gif-key');
    gifApiKeyCache = fs.readFileSync(keyPath, 'utf8').trim() || '';
  } catch {
    gifApiKeyCache = '';
  }
  return gifApiKeyCache;
}

function registerGifHandler() {
  ipcMain.handle('gif:search', async (_event, url) => {
    if (typeof url !== 'string' || !url.startsWith(GIF_API_PREFIX)) {
      return { status: 400, body: JSON.stringify({ error: { code: 'validation', message: 'Invalid GIF API URL' } }) };
    }
    const key = resolveGifApiKey();
    if (!key) {
      return { status: 403, body: JSON.stringify({ error: { code: 'client_not_registered', message: 'No GIF API key configured' } }) };
    }
    try {
      const response = await fetch(url, {
        headers: { Authorization: `Bearer ${key}` },
        signal: AbortSignal.timeout(15000),
      });
      const body = await response.text();
      return { status: response.status, body };
    } catch (err) {
      return { status: 503, body: JSON.stringify({ error: { code: 'upstream_unavailable', message: String(err) } }) };
    }
  });
}
