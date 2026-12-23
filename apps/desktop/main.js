/**
 * Ricuci desktop — Electron shell around the web converter.
 *
 * Loads the Astro build (synced into renderer/ by scripts/sync-renderer.mjs)
 * through a custom app:// protocol so the site's absolute asset URLs work
 * unchanged. The app is the converter only: every landing route (the root and
 * /<lang>/) is mapped onto that language's converter, the marketing landing is
 * never reachable.
 *
 * Conversion stays 100% local, exactly like in the browser: no design data
 * ever leaves the machine (fonts are bundled, OFL). The only network traffic
 * is the once-per-launch update check against the GitHub releases metadata,
 * plus — on Windows only — the download of a new installer once one exists.
 * Nothing about the user's designs is ever sent. Disable the whole thing with
 * RICUCI_NO_UPDATE_CHECK=1.
 */
const { app, BrowserWindow, dialog, net, protocol, shell } = require('electron');
const path = require('node:path');
const { pathToFileURL } = require('node:url');

const RENDERER_DIR = path.join(__dirname, 'renderer');
const SMOKE_TEST = process.argv.includes('--smoke-test');
const UPDATE_CHECK_TEST = process.argv.includes('--update-check-test');

const RELEASES_API =
  'https://api.github.com/repos/Federicokalik/embroidery-converter-kit/releases/latest';
const RELEASES_PAGE =
  'https://github.com/Federicokalik/embroidery-converter-kit/releases/latest';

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

async function notifyUpdate(win) {
  const update = await checkForUpdate();
  if (update === null || win.isDestroyed()) return;
  const { response } = await dialog.showMessageBox(win, {
    type: 'info',
    title: 'Ricuci',
    message: `È disponibile Ricuci ${update.tag}`,
    detail: 'Scarica la nuova versione dalla pagina delle release.',
    buttons: ['Scarica', 'Più tardi'],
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
    const { response } = await dialog.showMessageBox(win, {
      type: 'info',
      title: 'Ricuci',
      message: `Ricuci ${info.version} è pronto`,
      detail: 'La nuova versione è stata scaricata. Riavvia per installarla.',
      buttons: ['Riavvia ora', 'Al prossimo avvio'],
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

/** app://-/<path> → file inside renderer/ (directory routes get index.html). */
function resolveRendererFile(requestUrl) {
  let pathname = decodeURIComponent(new URL(requestUrl).pathname);
  // The landings are pruned from the desktop build: serve the converter in the
  // same language instead ('/' -> /convert/, '/en/' -> /en/convert/).
  if (/^\/(?:[a-z]{2}\/?)?$/.test(pathname)) pathname = path.posix.join(pathname, 'convert/');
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
  // The real converter URL, not '/': the language selector derives the sibling
  // page from location.pathname, so it must see the actual logical path.
  void win.loadURL('app://-/convert/');

  if (SMOKE_TEST) runSmokeTest(win);
  return win;
}

/** Load the converter, then walk the language selector through every locale:
 *  each switch is a real navigation and must land on that language's page. */
function runSmokeTest(win) {
  const wc = win.webContents;
  const fail = (reason) => {
    console.error('SMOKE_FAIL %s', reason);
    app.exit(1);
  };
  const timeout = setTimeout(() => fail(`timeout at ${wc.getURL()}`), 30_000);
  let pending = null; // locales still to visit, read from the selector itself
  let expected = 'it';

  wc.on('did-fail-load', (_e, code, desc, url) => fail(`${code} ${desc} ${url}`));
  wc.on('did-finish-load', async () => {
    try {
      const page = await wc.executeJavaScript(`({
        lang: document.documentElement.lang,
        options: [...document.querySelectorAll('#lang-select option')].map((o) => o.value),
        converter: document.querySelector('input[type=file]') !== null,
      })`);
      if (page.lang !== expected || !page.converter || page.options.length < 2) {
        return fail(`expected the ${expected} converter at ${wc.getURL()}, got ${JSON.stringify(page)}`);
      }
      console.log('SMOKE_PAGE lang=%s url=%s', page.lang, wc.getURL());

      // Every other locale, then back to Italian.
      pending ??= [...page.options.filter((l) => l !== 'it'), 'it'];
      if (pending.length === 0) {
        clearTimeout(timeout);
        console.log('SMOKE_OK title=%s url=%s', wc.getTitle(), wc.getURL());
        return app.quit();
      }
      expected = pending.shift();
      await wc.executeJavaScript(`{
        const sel = document.querySelector('#lang-select');
        sel.value = ${JSON.stringify(expected)};
        sel.dispatchEvent(new Event('change', { bubbles: true }));
      }`);
    } catch (err) {
      fail(String(err));
    }
  });
}

app.whenReady().then(() => {
  protocol.handle('app', (request) => {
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
