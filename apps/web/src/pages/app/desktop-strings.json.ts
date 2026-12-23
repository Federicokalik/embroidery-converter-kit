/**
 * Strings for the native dialogs of the desktop shell, prerendered as
 * app/desktop-strings.json: { [lang]: { [key]: text } }. Electron's main
 * process cannot import the i18n store, so apps/desktop/main.js reads this
 * file from its bundled renderer. Desktop-only: targetPrune drops /app from
 * the web build.
 */
import type { APIRoute } from 'astro';
import { LANGS, translate } from '../../i18n/i18n';
import { STRINGS } from '../../i18n/strings';

const keys = Object.keys(STRINGS).filter((key) => key.startsWith('app.update.'));

export const GET: APIRoute = () =>
  Response.json(
    Object.fromEntries(
      LANGS.map(({ code }) => [
        code,
        Object.fromEntries(keys.map((key) => [key, translate(code, key)])),
      ]),
    ),
  );
