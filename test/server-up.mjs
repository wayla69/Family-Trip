// Wait until a test server answers /healthz. It applies every migration before it listens, which took over 20 s on a busy PC: the suites used to
// stop waiting then and start anyway, and failed with ECONNREFUSED as if the app were broken (Dec 2026). A server that is ready ends the wait at
// once, so the long limit costs nothing; one that exits, or never answers, is said in words.
//   await serverUp(base, child)        child = the spawned server; throws when it exits or is not up in time (TEST_BOOT_MS, default 120000)
export async function serverUp(base, child, ms = Number(process.env.TEST_BOOT_MS) || 120000) {
  const end = Date.now() + ms; let last = 'no answer';
  while (Date.now() < end) {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`the test server exited before it was ready (${child.signalCode || 'code ' + child.exitCode}) — its own message is above`);
    try { const r = await fetch(base + '/healthz', { signal: AbortSignal.timeout(5000) }); if (r.ok) return; last = 'HTTP ' + r.status; } catch (e) { last = e.cause?.code || e.name; }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`the test server at ${base} was not ready after ${Math.round(ms / 1000)} s (last: ${last}) — is the computer or its Postgres very busy? TEST_BOOT_MS sets a longer wait`);
}

// Stop it and wait until it is gone. One that has already exited sends no second 'exit', so waiting for that would hang the suite.
export async function serverDown(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((r) => { child.once('exit', r); child.kill(); });
}
