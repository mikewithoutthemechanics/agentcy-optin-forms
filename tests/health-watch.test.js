/**
 * The watcher is the thing you find out about when everything else has already
 * failed, so its failure modes are the tests that matter most here:
 *
 *  - it must be silent while healthy (an email every healthy run would train
 *    you to ignore it, which defeats the entire purpose)
 *  - it must alert, naming the actual failure, when something breaks
 *  - it must not leak to anyone who guesses the URL
 *  - it must answer 200 even when unhealthy, or Vercel retries a cron job that
 *    has already done its job
 */

const { test } = require('node:test');
const assert = require('node:assert');

function load({ cronSecret, resendKey = 'test-resend-key' } = {}) {
  for (const k of ['CRON_SECRET', 'RESEND_API_KEY', 'ALERT_EMAIL', 'RESEND_REPLY_TO', 'RESEND_FROM']) {
    delete process.env[k];
  }
  process.env.AIRTABLE_API_KEY = 'test-airtable-token';
  if (cronSecret) process.env.CRON_SECRET = cronSecret;
  if (resendKey !== undefined) process.env.RESEND_API_KEY = resendKey;
  process.env.ALERT_EMAIL = 'ops@example.co.za';
  process.env.RESEND_FROM = 'Agentcy <optin@concierge.agentcy.co.za>';

  delete require.cache[require.resolve('../api/cron/health-watch.js')];
  return require('../api/cron/health-watch.js');
}

function fakeRes() {
  return {
    statusCode: 0, body: null, headers: {},
    setHeader(k, v) { this.headers[k] = v; },
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
}

async function run(handler, { auth = null } = {}) {
  const req = { method: 'GET', headers: auth ? { authorization: auth } : {} };
  const res = fakeRes();
  await handler(req, res);
  return res;
}

/** Stub the Airtable write probe that runChecks() performs. */
function stubAirtable(status) {
  let created = 0;
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (!u.includes('api.airtable.com')) throw new Error(`unexpected fetch: ${url}`);
    if (opts.method === 'POST') {
      created += 1;
      if (status < 400) {
        return { ok: true, status: 200, json: async () => ({ id: 'recProbe' }), text: async () => '{}' };
      }
      return { ok: false, status, json: async () => ({}), text: async () => 'denied' };
    }
    // Read (corroboration) and delete.
    if (opts.method === 'DELETE') return { ok: true, status: 200, text: async () => '{}' };
    return {
      ok: status < 400,
      status,
      json: async () => ({ records: [] }),
      text: async () => 'error',
    };
  };
  return () => created;
}

function captureResend() {
  const sent = [];
  const inner = global.fetch;
  global.fetch = async (url, opts = {}) => {
    if (String(url).includes('api.airtable.com')) return inner(url, opts);
    if (String(url).includes('api.resend.com')) {
      sent.push(JSON.parse(opts.body));
      return { ok: true, status: 200, json: async () => ({ id: 'em1' }), text: async () => '{}' };
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
  return sent;
}

test('stays silent while healthy - no email, so alerts are never noise', async () => {
  stubAirtable(200);
  const sent = captureResend();
  const res = await run(load({ resendKey: 'k' }));

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.notified, false);
  assert.equal(sent.length, 0, 'a healthy run must not email anyone');
});

test('alerts with the specific failure when Airtable is down', async () => {
  stubAirtable(403);
  const sent = captureResend();
  const res = await run(load({ resendKey: 'k' }));

  assert.equal(res.statusCode, 200, 'still 200: the alert is the report, not the status');
  assert.equal(res.body.ok, false);
  assert.equal(sent.length, 1);
  assert.match(sent[0].subject, /DOWN/);
  assert.match(sent[0].text, /airtable: .*HTTP 403/);
  assert.deepEqual(sent[0].to, ['ops@example.co.za']);
});

test('tells you leads are rescued by hand, not rejected', async () => {
  stubAirtable(403);
  const sent = captureResend();
  await run(load({ resendKey: 'k' }));

  // The rescue-by-email path means a visitor is not shown an error, so telling
  // them submissions "are being rejected" would send them hunting for a bug
  // that is not there - and would hide the fact that leads need manual entry.
  assert.match(sent[0].text, /emailed to you instead/i);
  assert.doesNotMatch(sent[0].text, /no leads are being recorded/i);
});

test('checks the write path, not just a read', async () => {
  const created = stubAirtable(200);
  const sent = captureResend();
  const res = await run(load({ resendKey: 'k' }));

  assert.equal(res.body.ok, true);
  assert.equal(created(), 1, 'it wrote a probe record, because that is the operation that loses leads');
  assert.equal(sent.length, 0);
});

test('a healthy probe leaves no record behind', async () => {
  let deleted = false;
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (opts.method === 'DELETE') { deleted = true; return { ok: true, status: 200, text: async () => '{}' }; }
    if (opts.method === 'POST') return { ok: true, status: 200, json: async () => ({ id: 'recProbe' }), text: async () => '{}' };
    return { ok: true, status: 200, json: async () => ({ records: [] }), text: async () => '{}' };
  };
  const res = await run(load({ resendKey: 'k' }));

  assert.equal(res.body.ok, true);
  assert.equal(deleted, true, 'the probe row is cleaned up, so it never pollutes the pipeline');
});

test('does not cry wolf when a write fails but reads still work', async () => {
  // Airtable throttles per request type. If the write probe is unlucky but the
  // read corroboration succeeds, the endpoint's own retries will have coped
  // and no lead is being lost - so this must not page anyone.
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (opts.method === 'POST') {
      return { ok: false, status: 403, json: async () => ({}), text: async () => 'throttled' };
    }
    return { ok: true, status: 200, json: async () => ({ records: [] }), text: async () => '{}' };
  };
  const sent = captureResend();
  const res = await run(load({ resendKey: 'k' }));

  assert.equal(res.body.ok, true, 'a transient write failure is not an outage');
  assert.equal(sent.length, 0, 'and it did not email about a blip');
});

test('a network error while probing is a failed probe, not a crashed endpoint', async () => {
  // Regression: probeWrite() used to let the exception escape runChecks(), so any
  // timeout or DNS blip against Airtable surfaced as a bare 500 from /api/health.
  // The endpoint then reports a broken monitor instead of the health of the
  // pipeline - the cry-wolf failure the rest of this file exists to prevent.
  global.fetch = async (url, opts = {}) => {
    if (opts.method === 'POST') throw new TypeError('fetch failed');
    return { ok: true, status: 200, json: async () => ({ records: [] }), text: async () => '{}' };
  };
  const sent = captureResend();
  const res = await run(load({ resendKey: 'k' }));

  assert.equal(res.statusCode, 200, 'the monitor answered instead of throwing');
  assert.equal(res.body.ok, true, 'an unreachable write plus a healthy read is still transient');
  assert.equal(sent.length, 0, 'and it did not page about a network blip');
});

test('a network error on both the write and the read is reported, still not 500', async () => {
  global.fetch = async () => { throw new TypeError('fetch failed'); };
  const sent = captureResend();
  const res = await run(load({ resendKey: 'k' }));

  assert.equal(res.statusCode, 200);
  assert.equal(res.body.ok, false, 'Airtable genuinely unreachable means leads need a human');
  assert.equal(sent.length, 1, 'and it gets reported');
  assert.match(sent[0].text, /could not reach Airtable/i);
});

test('a failed probe-record delete does not fail the health check', async () => {
  // The probe row is cleanup, not the check. If the delete throws the probe has
  // already proven the write path works, so reporting an outage here would be
  // wrong - and it would page on every healthy run that left a row behind.
  global.fetch = async (url, opts = {}) => {
    if (opts.method === 'POST') {
      return { ok: true, status: 200, json: async () => ({ id: 'recProbe' }), text: async () => '{}' };
    }
    if (opts.method === 'DELETE') throw new TypeError('fetch failed');
    return { ok: true, status: 200, json: async () => ({ records: [] }), text: async () => '{}' };
  };
  const sent = captureResend();
  const res = await run(load({ resendKey: 'k' }));

  assert.equal(res.body.ok, true, 'the write path is what saves leads, and it worked');
  assert.equal(sent.length, 0);
});

test('still reports a genuine outage when the write and the read both fail', async () => {
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (opts.method === 'POST') {
      return { ok: false, status: 403, json: async () => ({}), text: async () => 'denied' };
    }
    return { ok: false, status: 403, json: async () => ({}), text: async () => 'denied' };
  };
  const sent = captureResend();
  const res = await run(load({ resendKey: 'k' }));

  assert.equal(res.body.ok, false, 'both paths failing really does lose leads');
  assert.equal(sent.length, 1, 'and it gets reported');
});

test('alerts when Airtable is missing entirely, not just erroring', async () => {
  const handler = load({ resendKey: 'k' });
  // runChecks() reads the environment per call, so unsetting the key here is
  // enough to exercise the misconfigured path.
  const saved = process.env.AIRTABLE_API_KEY;
  delete process.env.AIRTABLE_API_KEY;
  const sent = captureResend();
  const res = await run(handler);
  process.env.AIRTABLE_API_KEY = saved;

  assert.equal(res.body.ok, false);
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /AIRTABLE_API_KEY not set/);
});

test('rejects a caller with the wrong secret', async () => {
  stubAirtable(200);
  const handler = load({ cronSecret: 'right-secret', resendKey: 'k' });

  const bad = await run(handler, { auth: 'Bearer wrong-secret' });
  assert.equal(bad.statusCode, 401);

  const none = await run(handler);
  assert.equal(none.statusCode, 401);
});

test('accepts the cron with the right secret', async () => {
  stubAirtable(200);
  const handler = load({ cronSecret: 'right-secret', resendKey: 'k' });
  const res = await run(handler, { auth: 'Bearer right-secret' });
  assert.equal(res.statusCode, 200);
});

test('reports rather than emails when Resend itself is the broken part', async () => {
  stubAirtable(403);
  const handler = load({ cronSecret: undefined, resendKey: undefined });

  global.fetch = async (url) => {
    if (String(url).includes('api.airtable.com')) {
      return { ok: false, status: 403, json: async () => ({}), text: async () => 'nope' };
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
  const res = await run(handler);

  assert.equal(res.statusCode, 200, 'a monitor with no email still reports');
  assert.equal(res.body.notified, false, 'and says honestly that nobody was told');
});

test('a revoked token is reported as an outage, not a blip', async () => {
  // 401 means the token is gone. Retrying cannot help, and the read
  // corroboration will also fail, so this must page.
  let reads = 0;
  global.fetch = async (url, opts = {}) => {
    const u = String(url);
    if (opts.method === 'POST') {
      return { ok: false, status: 401, json: async () => ({}), text: async () => 'unauthorized' };
    }
    reads += 1;
    return { ok: false, status: 401, json: async () => ({}), text: async () => 'unauthorized' };
  };
  const sent = captureResend();
  const res = await run(load({ resendKey: 'k' }));

  assert.equal(res.body.ok, false);
  assert.equal(reads, 1, 'one corroboration read, no retry loop');
  assert.equal(sent.length, 1);
  assert.match(sent[0].text, /401/);
});

test('every module falls back to the same Airtable base id', () => {
  // The fallback is duplicated across the functions, and it had already drifted
  // in three of them (app0CK3JUNYEGcMTV vs app0CK3JUNYEGcCMV). It only stays
  // invisible while AIRTABLE_BASE_ID is set in the environment; the moment that
  // key is missing, the typo'd files silently address a base that does not exist
  // and unsubscribe/followup start failing for everyone.
  const fs = require('node:fs');
  const path = require('node:path');
  const apiDir = path.join(__dirname, '..', 'api');

  const walk = (dir) =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return walk(full);
      return entry.name.endsWith('.js') ? [full] : [];
    });

  const found = new Map();
  for (const file of walk(apiDir)) {
    const src = fs.readFileSync(file, 'utf8');
    const m = src.match(/app0CK3JUNYEGcM?TV|app0CK3JUNYEGcCMV/g);
    if (m) for (const id of m) found.set(id, (found.get(id) || 0) + 1);
  }

  assert.equal(found.size, 1, `expected exactly one base id, found ${[...found.keys()].join(', ')}`);
  assert.ok(found.has('app0CK3JUNYEGcCMV'), 'and it must be the real one, app0CK3JUNYEGcCMV');
});

test('the public health endpoint and the watcher agree on health', async () => {
  stubAirtable(200);
  const sent = captureResend();

  delete require.cache[require.resolve('../api/health.js')];
  const health = require('../api/health.js');
  const endpointRes = fakeRes();
  await health({ method: 'GET', headers: {} }, endpointRes);

  const watcherRes = await run(load({ resendKey: 'k' }));

  assert.equal(endpointRes.statusCode, 200);
  assert.equal(watcherRes.body.ok, true);
  assert.equal(sent.length, 0);
});
