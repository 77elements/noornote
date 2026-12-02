import { defineConfig, type PluginOption } from 'vite';
import { resolve } from 'path';
import { writeFileSync, mkdirSync } from 'node:fs';
import { visualizer } from 'rollup-plugin-visualizer';

// Unique id per build. It is baked into the running bundle via define(__BUILD_ID__) and
// written to dist/version.json by the plugin below. The web update banner (WebUpdateCheck)
// compares the running id against the freshly deployed version.json to detect a new
// deployment and prompts the user to reload.
const BUILD_ID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;

function buildIdPlugin(): PluginOption {
  return {
    name: 'noornote-build-id',
    apply: 'build',
    closeBundle() {
      const distDir = resolve(import.meta.dirname, 'dist');
      mkdirSync(distDir, { recursive: true });
      writeFileSync(
        resolve(distDir, 'version.json'),
        JSON.stringify({ id: BUILD_ID })
      );
    },
  };
}

// Dev-only: resolve /download/ and /ad-banners/ to their public/*/index.html
// instead of falling into the SPA fallback (which renders an empty view and
// the app router bounces to /). Production web servers resolve directory
// indexes natively — this keeps dev behaving like prod.
function staticDirIndexPlugin(): PluginOption {
  return {
    name: 'noornote-static-dir-index',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use((req, _res, next) => {
        const raw = (req.url || '').split('?')[0] ?? '';
        const path = raw.split('#')[0] ?? '';
        if (/^\/(download|ad-banners)\/?$/.test(path)) {
          req.url = path.replace(/\/$/, '') + '/index.html';
        }
        next();
      });
    },
  };
}

export default defineConfig({
  // Base URL: './' for Electron (file:// protocol), '/' for Web (SPA deep links)
  base: process.env.ELECTRON_BUILD ? './' : '/',

  // Development server configuration
  server: {
    port: 3000,
    host: '127.0.0.1', // Explicit IPv4 localhost instead of 'true'
    open: false, // Don't auto-open browser (Tauri app will open instead)
    // TEMP: hot reload off — manual reload while working on the UI
    hmr: false,
    // Prevent browser caching of assets in dev mode
    headers: {
      'Cache-Control':
        'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0',
      Pragma: 'no-cache',
      Expires: '0',
    },
    // Proxy for media uploads to bypass CORS in development
    proxy: {
      '/proxy/blossom.nostr.build': {
        target: 'https://blossom.nostr.build',
        changeOrigin: true,
        rewrite: path => path.replace(/^\/proxy\/blossom\.nostr\.build/, ''),
      },
      '/proxy/nostr.build': {
        target: 'https://nostr.build',
        changeOrigin: true,
        rewrite: path => path.replace(/^\/proxy\/nostr\.build/, ''),
      },
      '/proxy/blossom.band': {
        target: 'https://blossom.band',
        changeOrigin: true,
        rewrite: path => path.replace(/^\/proxy\/blossom\.band/, ''),
      },
      '/proxy/blossom.primal.net': {
        target: 'https://blossom.primal.net',
        changeOrigin: true,
        rewrite: path => path.replace(/^\/proxy\/blossom\.primal\.net/, ''),
      },
    },
  },

  // Build configuration
  build: {
    target: 'es2020',
    outDir: 'dist',
    assetsDir: 'assets',
    sourcemap: true,

    // Bundle size optimization
    rollupOptions: {
      input: {
        main: resolve(import.meta.dirname, 'index.html'),
      },
      output: {
        // Vite 8 (Rolldown) only supports the function form of manualChunks.
        // Module-id → chunk mapping equivalent to the previous object form;
        // matches are ordered, most specific first. App code (no node_modules)
        // returns undefined and lands in the default chunks.
        manualChunks(id: string): string | undefined {
          if (!id.includes('node_modules')) return undefined;
          // Nostr protocol
          if (id.includes('node_modules/nostr-tools/')) return 'nostr-tools';
          // NDK core (NOT the vendored cache adapter — that stays with app code)
          if (id.includes('node_modules/@nostr-dev-kit/ndk/')) return 'ndk';
          // IndexedDB (Dexie)
          if (id.includes('node_modules/dexie/')) return 'dexie';
          // Note: @noble/curves is huge and only needed for NIP-44 decrypt on login.
          // Splitting it out keeps the main `crypto` chunk (used early) leaner —
          // the curve math loads in parallel instead of blocking initial decrypt.
          if (id.includes('node_modules/@noble/curves/')) return 'noble-curves';
          // Crypto primitives (@noble, @scure) used by nostr-tools + NDK
          if (
            id.includes('node_modules/@noble/hashes/') ||
            id.includes('node_modules/@noble/ciphers/') ||
            id.includes('node_modules/@scure/base/') ||
            id.includes('node_modules/@scure/bip32/') ||
            id.includes('node_modules/@scure/bip39/')
          ) {
            return 'crypto';
          }
          // Calendar / date (dayjs + Hijri)
          if (
            id.includes('node_modules/dayjs/') ||
            id.includes('node_modules/@calidy/dayjs-calendarsystems/')
          ) {
            return 'calendar';
          }
          // Markdown rendering — pulled out of main so ArticleView / ArticleEditorView /
          // ListingEditorView / ZapstoreAppView / helpers/processFootnotes load these
          // in parallel instead of bloating the App-Shell chunk.
          if (
            id.includes('node_modules/marked/') ||
            id.includes('node_modules/dompurify/')
          ) {
            return 'markdown';
          }
          // QR code generation — only used in AuthComponent (login) + QRCodeModal,
          // both relatively rare paths. Isolating keeps main leaner.
          if (id.includes('node_modules/qrcode/')) return 'qrcode';
          return undefined;
        },
        // Asset naming for caching
        chunkFileNames: 'assets/js/[name]-[hash].js',
        entryFileNames: 'assets/js/[name]-[hash].js',
        assetFileNames: 'assets/[ext]/[name]-[hash].[ext]',
      },
      // Suppress warnings for intentional mixed dynamic/static imports
      // These are used for code-splitting, lazy loading, and circular dependency avoidance
      onwarn(warning, warn) {
        // Rolldown (Vite 8) code for "dynamically imported but also statically imported"
        if (warning.code === 'INEFFECTIVE_DYNAMIC_IMPORT') {
          return;
        }
        // Legacy Rollup wording of the same pattern (kept until Vite 7 support is dropped)
        if (
          warning.code === 'PLUGIN_WARNING' &&
          warning.message?.includes('dynamically imported') &&
          warning.message?.includes('statically imported')
        ) {
          return;
        }
        // Suppress eval warnings from external packages (tseep)
        if (warning.code === 'EVAL' && warning.id?.includes('node_modules')) {
          return;
        }
        warn(warning);
      },
    },

    // Performance budgets — calibrated for this app's actual chunk profile.
    // The four largest chunks are all expected shapes:
    //   • prayer-cities (~2 MB)    — bundled GeoNames JSON, dynamic-imported by the
    //                                nostr-majlis addon only. Pure data, can't shrink
    //                                without splitting the dataset (low ROI).
    //   • main (~1.1 MB)           — App-Shell: 276 app-code files (own components +
    //                                services). Not third-party — vendor splitting won't help.
    //   • MediaCompressionService  — mediabunny lib, already dynamic-imported.
    //   • hls                      — hls.js, already dynamic-imported (live-stream addon).
    // Three of four are lazy. 2200 kB is the threshold at which only a true regression
    // (e.g. accidentally importing prayer-cities statically, or pulling in a new 2 MB+
    // dependency) would re-trigger the warning — that's the signal we actually care about.
    chunkSizeWarningLimit: 2200, // KB uncompressed

    // Minification
    minify: 'esbuild',
    // 'esbuild' (not lightningcss default): lightningcss dedupes
    // -webkit-backdrop-filter as an alias and drops the standard
    // backdrop-filter property — Chromium/Firefox ignore the -webkit- alias,
    // killing the blur on all marble-glass surfaces in production builds.
    cssMinify: 'esbuild',
  },

  // CSS configuration
  css: {
    devSourcemap: true,
  },

  // TypeScript path resolution
  resolve: {
    alias: {
      '@': resolve(import.meta.dirname, 'src'),
      '@components': resolve(import.meta.dirname, 'src/components'),
      '@services': resolve(import.meta.dirname, 'src/services'),
      '@helpers': resolve(import.meta.dirname, 'src/helpers'),
      '@state': resolve(import.meta.dirname, 'src/state'),
      '@types': resolve(import.meta.dirname, 'src/types'),
    },
  },

  // Plugin configuration
  plugins: [
    buildIdPlugin(),
    staticDirIndexPlugin(),
    // Bundle analyzer for development
    ...(process.env.ANALYZE
      ? [
          visualizer({
            filename: 'dist/bundle-analysis.html',
            open: true,
            gzipSize: true,
            brotliSize: true,
          }) as PluginOption,
        ]
      : []),
  ],

  envPrefix: ['VITE_'],

  // Environment variables
  define: {
    __APP_VERSION__: JSON.stringify(process.env.npm_package_version),
    __BUILD_DATE__: JSON.stringify(new Date().toISOString()),
    __BUILD_ID__: JSON.stringify(BUILD_ID),
    // gifs.nostr.build API key — intentionally ONLY set during APK builds
    // (GNB_API_KEY env, exported by the /apk skill from the local key file).
    // Never present in web bundles. Electron uses its main process instead.
    __GNB_API_KEY__: JSON.stringify(process.env.GNB_API_KEY ?? ''),
  },

  // Preview server (for production builds)
  preview: {
    port: 4173,
    host: true,
  },
});
