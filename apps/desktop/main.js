/**
 * Ricuci desktop — Electron shell around the web converter.
 *
 * Loads the Astro build (synced into renderer/ by scripts/sync-renderer.mjs)
 * through a custom app:// protocol so the site's absolute asset URLs work
 * unchanged. The app is the converter only: the root picks the startup language
 * (see startPage), /<lang>/ is mapped onto that language's converter, and the
 * marketing landing is never reachable.
 *
 * Conversion stays 100% local, exactly like in the browser: no design data
 * ever leaves the machine (fonts are bundled, OFL). The only network traffic
 * is the once-per-launch update check against the GitHub releases metadata,
 * plus — on Windows only — the download of a new installer once one exists.
 * Nothing about the user's designs is ever sent. Disable the whole thing with
 * RICUCI_NO_UPDATE_CHECK=1.
 */
const { app, BrowserWindow, dialog, net, protocol, shell } = require('electron');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const RENDERER_DIR = path.join(__dirname, 'renderer');
const SMOKE_TEST = process.argv.includes('--smoke-test');
const UPDATE_CHECK_TEST = process.argv.includes('--update-check-test');

const RELEASES_API =
  'https://api.github.com/repos/Federicokalik/embroidery-converter-kit/releases/latest';
const RELEASES_PAGE =
  'https://github.com/Federicokalik/embroidery-converter-kit/releases/latest';

/** The locales the renderer is prerendered in (LANGS in apps/web/src/i18n). */
const LANGS = ['it', 'en', 'fr', 'de', 'es', 'pt'];

/** First supported system language ('de-AT' → 'de'); English otherwise. */
function systemLang() {
  for (const tag of app.getPreferredSystemLanguages()) {
    const code = tag.toLowerCase().split(/[-_]/, 1)[0];
    if (LANGS.includes(code)) return code;
  }
  return 'en';
}

/** 'v0.2.1' → [0, 2, 1]; anything unparsable → null. */
function parseVersion(tag) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(tag).trim());
  return m === null ? null : [Number(m[1]), Number(m[2]), Number(m[3])];
}

function isNewer(latest, current) {
  for (let i = 0; i < 3; i++) {
    if (latest[i] !== current[i]) return latest[i] > current[i];
  }
  return false;
}

/** One GET to the releases metadata; resolves to null when up to date,
 *  offline, rate-limited or anything else — never throws, never blocks. */
async function checkForUpdate() {
  const current = parseVersion(app.getVersion());
  if (current === null) return null;
  try {
    const res = await net.fetch(RELEASES_API, {
      headers: { Accept: 'application/vnd.github+json' },
    });
    if (!res.ok) return null;
    const release = await res.json();
    const latest = parseVersion(release.tag_name);
    if (latest === null || !isNewer(latest, current)) return null;
    return { tag: release.tag_name, url: release.html_url ?? RELEASES_PAGE };
  } catch {
    return null;
  }
}

/** The dialog strings of every locale, generated from the web i18n store by
 *  apps/web/src/pages/app/desktop-strings.json.ts. */
function dialogStrings() {
  return JSON.parse(
    fs.readFileSync(path.join(RENDERER_DIR, 'app', 'desktop-strings.json'), 'utf8'),
  );
}

/** Dialog translator for the language the app is being used in: the last one
 *  picked in the selector, else the system one (same rule as startPage). */
async function dialogTranslator(win) {
  let lang = null;
  try {
    lang = await win.webContents.executeJavaScript(`localStorage.getItem('ricuci-lang')`);
  } catch {
    // Page gone or storage unavailable: the system language will do.
  }
  const strings = dialogStrings()[LANGS.includes(lang) ? lang : systemLang()];
  return (key, version = '') => strings[`app.update.${key}`].replace('{version}', version);
}

async function notifyUpdate(win) {
  const update = await checkForUpdate();
  if (update === null || win.isDestroyed()) return;
  const t = await dialogTranslator(win);
  if (win.isDestroyed()) return;
  const { response } = await dialog.showMessageBox(win, {
    type: 'info',
    title: 'Ricuci',
    message: t('available', update.tag),
    detail: t('availableDetail'),
    buttons: [t('download'), t('later')],
    defaultId: 0,
    cancelId: 1,
  });
  if (response === 0) void shell.openExternal(update.url);
}

/**
 * Windows gets real in-place updates: electron-updater pulls the new NSIS
 * installer in the background and runs it silently, keeping the directory
 * chosen at install time. The other two platforms stay on notifyUpdate():
 * - macOS — Squirrel.Mac refuses to update an app without a Developer ID
 *   signature, so an auto-update would fail on every launch.
 * - Linux — the AppImage is the one artifact with a real verification chain
 *   (GPG-signed SHA256SUMS); replacing it in place would bypass that.
 */
async function runUpdater(win) {
  if (process.platform !== 'win32' || !app.isPackaged) return notifyUpdate(win);

  // Required lazily so unpackaged runs (dev, --smoke-test) never load it.
  const { autoUpdater } = require('electron-updater');
  autoUpdater.autoDownload = true;
  // Declining the restart only defers it: the installer runs on the next quit.
  autoUpdater.autoInstallOnAppQuit = true;
  // Offline, rate-limited, or a release without latest.yml: stay silent. The
  // converter works fine without ever reaching the network.
  autoUpdater.on('error', () => {});

  autoUpdater.on('update-downloaded', async (info) => {
    if (win.isDestroyed()) return;
    const t = await dialogTranslator(win);
    if (win.isDestroyed()) return;
    const { response } = await dialog.showMessageBox(win, {
      type: 'info',
      title: 'Ricuci',
      message: t('ready', info.version),
      detail: t('readyDetail'),
      buttons: [t('restart'), t('nextLaunch')],
      defaultId: 0,
      cancelId: 1,
    });
    // (isSilent, isForceRunAfter): no wizard on update, reopen when done.
    if (response === 0) setImmediate(() => autoUpdater.quitAndInstall(true, true));
  });

  try {
    await autoUpdater.checkForUpdates();
  } catch {
    // Updater failures are never the user's problem.
  }
}

protocol.registerSchemesAsPrivileged([
  {
    scheme: 'app',
    privileges: { standard: true, secure: true, supportFetchAPI: true },
  },
]);

/**
 * app://-/ → a blank page that forwards to the converter in the language last
 * picked in the selector, or in the system one until the user picks any. The
 * choice lives in the renderer's localStorage ('ricuci-lang', written by
 * lang-switch.ts), so only a page on this origin can read it.
 */
function startPage() {
  const html = `<!doctype html><meta charset="utf-8"><title>Ricuci</title><script>
    let lang = null;
    try { lang = localStorage.getItem('ricuci-lang'); } catch {}
    if (!${JSON.stringify(LANGS)}.includes(lang)) lang = ${JSON.stringify(systemLang())};
    location.replace(lang === 'it' ? '/convert/' : '/' + lang + '/convert/');
  </script>`;
  return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8' } });
}

/** app://-/<path> → file inside renderer/ (directory routes get index.html). */
function resolveRendererFile(requestUrl) {
  let pathname = decodeURIComponent(new URL(requestUrl).pathname);
  // The landings are pruned from the desktop build: serve the converter in the
  // same language instead ('/en/' -> /en/convert/). '/' itself is startPage().
  if (/^\/[a-z]{2}\/?$/.test(pathname)) pathname = path.posix.join(pathname, 'convert/');
  if (pathname.endsWith('/')) pathname += 'index.html';
  if (path.extname(pathname) === '') pathname += '/index.html';
  const resolved = path.normalize(path.join(RENDERER_DIR, pathname));
  // Never serve outside the bundled renderer directory.
  if (!resolved.startsWith(RENDERER_DIR)) return null;
  return resolved;
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 900,
    minHeight: 600,
    show: !SMOKE_TEST,
    backgroundColor: '#f4f4f2',
    // Windows/macOS take the icon from the packaged executable; this covers
    // Linux and unpackaged `electron .` runs.
    icon: path.join(__dirname, 'build', 'icon.png'),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'preload.js'),
      // The version/platform reach the static About page via window.ricuci;
      // app.getVersion() stays the single source of truth.
      additionalArguments: [
        `--ricuci-version=${app.getVersion()}`,
        `--ricuci-platform=${process.platform}`,
      ],
    },
  });

  // Download links (GitHub Releases) and any other external URL open in the
  // system browser, never inside the app shell.
  win.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith('app://')) {
      event.preventDefault();
      void shell.openExternal(url);
    }
  });

  win.removeMenu();
  // startPage() forwards to the real converter URL: the language selector
  // derives the sibling page from location.pathname, so it must see it.
  void win.loadURL('app://-/');

  if (SMOKE_TEST) runSmokeTest(win);
  return win;
}

/** Start in the system language, walk the selector through every locale (each
 *  switch is a real navigation and must land on that language's page), then
 *  start again: the last choice must have been remembered. */
function runSmokeTest(win) {
  const wc = win.webContents;
  const fail = (reason) => {
    console.error('SMOKE_FAIL %s', reason);
    app.exit(1);
  };
  const timeout = setTimeout(() => fail(`timeout at ${wc.getURL()}`), 30_000);
  let expected = systemLang();
  const pending = LANGS.filter((l) => l !== expected);
  let restarted = false;

  wc.on('did-fail-load', (_e, code, desc, url) => {
    // -3 (ERR_ABORTED) is startPage() being replaced by the converter.
    if (code !== -3) fail(`${code} ${desc} ${url}`);
  });
  wc.on('did-finish-load', async () => {
    if (wc.getURL() === 'app://-/') return; // startPage(), about to forward
    try {
      const page = await wc.executeJavaScript(`({
        lang: document.documentElement.lang,
        options: [...document.querySelectorAll('#lang-select option')].map((o) => o.value),
        converter: document.querySelector('input[type=file]') !== null,
      })`);
      const complete = page.converter && page.options.join() === LANGS.join();
      if (page.lang !== expected || !complete) {
        return fail(`expected the ${expected} converter at ${wc.getURL()}, got ${JSON.stringify(page)}`);
      }
      console.log('SMOKE_PAGE lang=%s url=%s', page.lang, wc.getURL());

      if (pending.length > 0) {
        expected = pending.shift();
        await wc.executeJavaScript(`{
          const sel = document.querySelector('#lang-select');
          sel.value = ${JSON.stringify(expected)};
          sel.dispatchEvent(new Event('change', { bubbles: true }));
        }`);
      } else if (!restarted) {
        restarted = true;
        void wc.loadURL('app://-/');
      } else {
        const missing = LANGS.filter((l) => !dialogStrings()[l]?.['app.update.available']);
        if (missing.length > 0) return fail(`no dialog strings for ${missing}`);
        clearTimeout(timeout);
        console.log('SMOKE_OK title=%s url=%s', wc.getTitle(), wc.getURL());
        app.quit();
      }
    } catch (err) {
      fail(String(err));
    }
  });
}

// A throwaway profile: the test must neither read nor change the user's choice.
if (SMOKE_TEST) {
  app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'ricuci-smoke-')));
}

app.whenReady().then(() => {
  protocol.handle('app', (request) => {
    if (new URL(request.url).pathname === '/') return startPage();
    const file = resolveRendererFile(request.url);
    if (file === null) return new Response('forbidden', { status: 403 });
    return net.fetch(pathToFileURL(file).toString());
  });

  if (UPDATE_CHECK_TEST) {
    // CI probe: run the check headlessly and report, no window, no dialog.
    void checkForUpdate().then((update) => {
      console.log('UPDATE_CHECK current=%s result=%j', app.getVersion(), update);
      app.quit();
    });
    return;
  }

  const win = createWindow();

  // Once per launch, after the converter is up; silent when up to date.
  if (!SMOKE_TEST && process.env['RICUCI_NO_UPDATE_CHECK'] !== '1') {
    win.webContents.once('did-finish-load', () => void runUpdater(win));
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' || SMOKE_TEST) app.quit();
});
