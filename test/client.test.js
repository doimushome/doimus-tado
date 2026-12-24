"use strict";

// The API client: token handling around tado's v2 endpoints. Every HTTP request
// goes through a fake function that records it, so nothing leaves the process.

const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const session = require("../session");
const { createClient } = require("../client");
const auth = require("../auth");
const { makeFakeHttp, formOf } = require("./helpers");

const API = "https://my.tado.com";
const AUTH_BASE = "https://login.tado.com/oauth2";

let dataDir;
const previousDataDir = process.env.DOIMUS_DATA;

before(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "doimus-tado-client-"));
  process.env.DOIMUS_DATA = dataDir;
});

after(() => {
  session.__setSessionPath(null);
  if (previousDataDir === undefined) delete process.env.DOIMUS_DATA;
  else process.env.DOIMUS_DATA = previousDataDir;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(() => {
  session.__setSessionPath(null);
  session.clear();
});

function storeSession({ access = "access-1", refresh = "refresh-1", expiresIn = 600 } = {}) {
  session.save({
    access_token: access,
    refresh_token: refresh,
    expires_at: Math.floor(Date.now() / 1000) + expiresIn,
  });
}

function bearer(request) {
  return String(request.headers.Authorization || "").replace(/^Bearer\s+/, "");
}

test("a request carries the stored access token and reads the v2 endpoint", async () => {
  storeSession({ access: "access-xyz", expiresIn: 600 });
  const http = makeFakeHttp((request) => {
    assert.match(request.url, /\/api\/v2\/me$/);
    return { status: 200, body: { email: "user@example.com", homes: [{ id: 101, name: "Home" }] } };
  });
  const client = createClient({ http, session });

  const me = await client.getMe();

  assert.strictEqual(me.email, "user@example.com");
  assert.strictEqual(http.requests.length, 1);
  assert.strictEqual(http.requests[0].url, `${API}/api/v2/me`);
  assert.strictEqual(http.requests[0].method, "GET");
  assert.strictEqual(bearer(http.requests[0]), "access-xyz");
  assert.ok(http.requests[0].signal, "every request carries a timeout signal");
});

test("no session means a clear not-signed-in error and no HTTP call at all", async () => {
  const http = makeFakeHttp(() => ({ status: 200, body: {} }));
  const client = createClient({ http, session });

  await assert.rejects(
    () => client.getMe(),
    (err) => auth.isAuthError(err) && err.code === "not_signed_in" && /Sign in with tado/.test(err.message),
  );
  assert.strictEqual(http.requests.length, 0);
  assert.strictEqual(client.hasSession(), false);
});

test("an access token near expiry is refreshed first, and the rotated tokens are persisted", async () => {
  storeSession({ access: "access-old", refresh: "refresh-old", expiresIn: 30 });
  const http = makeFakeHttp((request) => {
    if (request.url === `${AUTH_BASE}/token`) {
      return { status: 200, body: { access_token: "access-new", refresh_token: "refresh-new", expires_in: 599 } };
    }
    return { status: 200, body: { ok: true } };
  });
  const client = createClient({ http, session });

  await client.getZoneStates(101);

  assert.strictEqual(http.requests.length, 2);
  assert.strictEqual(http.requests[0].url, `${AUTH_BASE}/token`);
  const body = formOf(http.requests[0].body);
  assert.strictEqual(body.grant_type, "refresh_token");
  assert.strictEqual(body.refresh_token, "refresh-old");
  assert.strictEqual(http.requests[1].url, `${API}/api/v2/homes/101/zoneStates`);
  assert.strictEqual(bearer(http.requests[1]), "access-new");

  const stored = session.load();
  assert.strictEqual(stored.access_token, "access-new");
  assert.strictEqual(stored.refresh_token, "refresh-new");
});

test("a 401 renews the token once and replays the request", async () => {
  storeSession({ access: "access-rejected", refresh: "refresh-1", expiresIn: 600 });
  let apiCalls = 0;
  const http = makeFakeHttp((request) => {
    if (request.url === `${AUTH_BASE}/token`) {
      return { status: 200, body: { access_token: "access-fresh", refresh_token: "refresh-2", expires_in: 599 } };
    }
    apiCalls += 1;
    if (bearer(request) === "access-rejected") {
      return { status: 401, body: { error: "unauthorized" } };
    }
    return { status: 200, body: { zoneStates: { 1: { setting: { power: "ON" } } } } };
  });
  const client = createClient({ http, session });

  const states = await client.getZoneStates(101);

  assert.strictEqual(apiCalls, 2, "the rejected call and the replay");
  assert.strictEqual(states[1].setting.power, "ON");
  assert.strictEqual(http.requests[1].url, `${AUTH_BASE}/token`);
  assert.strictEqual(session.load().refresh_token, "refresh-2");
});

test("a second 401 after renewing stops rather than looping", async () => {
  storeSession({ access: "access-rejected", refresh: "refresh-1", expiresIn: 600 });
  const http = makeFakeHttp((request) => {
    if (request.url === `${AUTH_BASE}/token`) {
      return { status: 200, body: { access_token: "access-fresh", refresh_token: "refresh-2", expires_in: 599 } };
    }
    return { status: 401, body: { error: "unauthorized" } };
  });
  const client = createClient({ http, session });

  await assert.rejects(
    () => client.getZones(101),
    (err) => auth.isAuthError(err) && err.code === "unauthorized",
  );
  assert.strictEqual(http.requests.length, 3, "call, refresh, one replay — no third attempt");
});

test("a refresh token tado refuses clears the stored session", async () => {
  storeSession({ access: "access-old", refresh: "refresh-stale", expiresIn: 30 });
  const http = makeFakeHttp(() => ({
    status: 400,
    body: { error: "invalid_grant", error_description: "The refresh_token is invalid." },
  }));
  const client = createClient({ http, session });

  await assert.rejects(
    () => client.getMe(),
    (err) => auth.isAuthError(err) && err.code === "invalid_grant",
  );
  assert.strictEqual(session.load(), null, "the dead session must not be replayed on the next poll");
  assert.strictEqual(client.hasSession(), false);
  assert.strictEqual(http.requests.length, 1);
});

test("a transient token-endpoint failure keeps the refresh token for the next attempt", async () => {
  storeSession({ access: "access-old", refresh: "refresh-good", expiresIn: 30 });
  let calls = 0;
  const http = makeFakeHttp((request) => {
    calls += 1;
    if (request.url === `${AUTH_BASE}/token`) return { status: 503, body: null };
    return { status: 200, body: {} };
  });
  const client = createClient({ http, session });

  await assert.rejects(() => client.getMe(), (err) => !auth.isAuthError(err) && /HTTP 503/.test(err.message));
  assert.strictEqual(session.load().refresh_token, "refresh-good");
  assert.strictEqual(calls, 1);

  // The next attempt refreshes again with the same refresh token and succeeds.
  const http2 = makeFakeHttp((request) => {
    if (request.url === `${AUTH_BASE}/token`) {
      return { status: 200, body: { access_token: "access-new", refresh_token: "refresh-good", expires_in: 599 } };
    }
    return { status: 200, body: { email: "user@example.com" } };
  });
  const client2 = createClient({ http: http2, session });
  const me = await client2.getMe();
  assert.strictEqual(me.email, "user@example.com");
});

test("concurrent callers share one refresh instead of racing the rotation", async () => {
  storeSession({ access: "access-old", refresh: "refresh-old", expiresIn: 30 });
  let refreshes = 0;
  const http = makeFakeHttp((request) => {
    if (request.url === `${AUTH_BASE}/token`) {
      refreshes += 1;
      return { status: 200, body: { access_token: "access-new", refresh_token: "refresh-new", expires_in: 599 } };
    }
    return { status: 200, body: { zoneStates: {} } };
  });
  const client = createClient({ http, session });

  await Promise.all([client.getZoneStates(101), client.getZoneStates(102), client.getZones(101)]);

  assert.strictEqual(refreshes, 1);
});

test("zone states are unwrapped, and a zone capabilities request hits its own path", async () => {
  storeSession({ expiresIn: 600 });
  const http = makeFakeHttp((request) => {
    if (/zoneStates$/.test(request.url)) return { status: 200, body: { zoneStates: { 1: { link: { state: "ONLINE" } } } } };
    if (/capabilities$/.test(request.url)) return { status: 200, body: { type: "HEATING", temperatures: { celsius: { min: 5, max: 25 } } } };
    return { status: 200, body: [] };
  });
  const client = createClient({ http, session });

  const states = await client.getZoneStates(101);
  assert.strictEqual(states["1"].link.state, "ONLINE");

  const capabilities = await client.getZoneCapabilities(101, 1);
  assert.strictEqual(capabilities.type, "HEATING");
  assert.strictEqual(http.requests.at(-1).url, `${API}/api/v2/homes/101/zones/1/capabilities`);
  assert.deepStrictEqual(await client.getZones(101), []);
});

test("overlay write and resume use PUT and DELETE on the zone overlay", async () => {
  storeSession({ expiresIn: 600 });
  const http = makeFakeHttp(() => ({ status: 200, body: {} }));
  const client = createClient({ http, session });

  await client.setZoneOverlay(101, 1, { setting: { type: "HEATING", power: "ON" }, termination: { type: "MANUAL" } });
  assert.strictEqual(http.requests[0].url, `${API}/api/v2/homes/101/zones/1/overlay`);
  assert.strictEqual(http.requests[0].method, "PUT");
  assert.strictEqual(http.requests[0].headers["Content-Type"], "application/json");
  assert.strictEqual(JSON.parse(http.requests[0].body).setting.power, "ON");

  await client.clearZoneOverlay(101, 1);
  assert.strictEqual(http.requests[1].method, "DELETE");
  assert.strictEqual(http.requests[1].body, undefined);
});

test("an API error carries tado's own message, and a 204 is an empty success", async () => {
  storeSession({ expiresIn: 600 });
  const http = makeFakeHttp((request) => {
    if (/zoneStates$/.test(request.url)) return { status: 404, body: { message: "home not found" } };
    if (/zones$/.test(request.url)) return { status: 204, body: null };
    return { status: 429, body: { error: "rate limit" } };
  });
  const client = createClient({ http, session });

  await assert.rejects(() => client.getZoneStates(999), /HTTP 404: home not found/);
  assert.deepStrictEqual(await client.getZones(999), []);
  await assert.rejects(() => client.getMe(), /rate limiting/);
});

test("the identity check uses a token passed in, not the stored session", async () => {
  const http = makeFakeHttp(() => ({ status: 200, body: { email: "user@example.com" } }));
  const client = createClient({ http, session });

  const me = await client.getMe("access-from-sign-in");

  assert.strictEqual(me.email, "user@example.com");
  assert.strictEqual(bearer(http.requests[0]), "access-from-sign-in");
  assert.strictEqual(http.requests.length, 1, "no refresh and no stored session involved");
});
