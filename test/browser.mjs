// The browser the tests drive: Playwright's Chromium, always in English.
// The app opens in the phone's language (core.js `lang`: English for en-*, else Thai) and the checks read English words. Without a locale of its
// own a page takes the computer's: English on the CI runner, Thai on a Windows PC with Thai — where Playwright's headless shell says "th" even
// though Windows itself is in English — so ui, story, weather and offline failed there and nowhere else (Dec 2026).
// Import `chromium` from here, not from 'playwright'. A context that names its own locale keeps it (test/visual.mjs is Thai).
import { chromium as pw } from 'playwright';

export const chromium = {
  executablePath: () => pw.executablePath(),
  async launch(opts) {
    const browser = await pw.launch(opts), fresh = browser.newContext.bind(browser);
    browser.newContext = (o) => fresh({ locale: 'en-US', ...o });
    return browser;
  },
};
