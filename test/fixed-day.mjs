// One fixed day for the browser in tests. The shipped books have fixed dates, so on the real clock every check that takes "before the trip"
// for granted passed only until 5 December 2026, when the Hong Kong book began (and CI went red on every branch).
//   fixedDay(ctx)         each page of this context opens on BEFORE, and the day keeps running from there
//   fixedDay(ctx, iso)    the same, on another day
// Only Date is moved: page.clock would also swap the timers, and an error thrown from one of its timers never reaches window.onerror
// (the error-report check needs that). A check that wants another day can still call page.clock.setFixedTime, which takes over (this script
// stands aside once Playwright's clock is in the page). The server stays on the real clock, so a context that has the server date
// something "today", or compares the phone's time with a time the server stamped, must stay on the real day.
export const BEFORE = '2026-11-20T10:00:00+07:00';   // two weeks before the Hong Kong book, the day test/visual.mjs uses
export const fixedDay = (ctx, day = BEFORE) => ctx.addInitScript((start) => {
  if (globalThis.__pwClock) return;
  const Real = Date, off = start - Real.now();
  function Shifted(...a) { if (!new.target) return new Real(Real.now() + off).toString(); return a.length ? new Real(...a) : new Real(Real.now() + off); }
  Shifted.prototype = Real.prototype;
  // not enumerable, as on the real Date: Playwright's clock copies the enumerable ones over its own, and this now() would then outlive setFixedTime
  for (const [k, v] of Object.entries({ now: () => Real.now() + off, parse: Real.parse, UTC: Real.UTC })) Object.defineProperty(Shifted, k, { value: v, writable: true, configurable: true });
  globalThis.Date = Shifted;
}, Date.parse(day));
