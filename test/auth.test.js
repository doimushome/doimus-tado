"use strict";

// The OAuth device-authorization protocol, exercised against a fake HTTP
// function. The request bodies asserted here are the ones tado expects: the
// public client id, the device-code grant and the refresh-token grant.

const { test } = require("node:test");
const assert = require("node:assert");

const auth = require("../auth");
const { makeFakeHttp, formOf } = require("./helpers");

const AUTH_BASE = "https://login.tado.com/oauth2";

test("deviceAuthorize posts the public client id and returns the code the user types", async () => {
  const http = makeFakeHttp(() => ({
    status: 200,
    body: {
      device_code: "device-code-1",
      user_code: "ABCD-EFGH",
      verification_uri: "https://login.tado.com/oauth2/device",
      verification_uri_complete: "https://login.tado.com/oauth2/device?user_code=ABCD-EFGH",
      interval: 5,
      expires_in: 300,
    },
  }));

  const flow = await auth.deviceAuthorize(http);

  assert.strictEqual(http.requests.length, 1);
  const request = http.requests[0];
  assert.strictEqual(request.url, `${AUTH_BASE}/device_authorize`);
  assert.strictEqual(request.method, "POST");
  assert.strictEqual(request.headers["Content-Type"], "application/x-www-form-urlencoded");
  const body = formOf(request.body);
  assert.strictEqual(body.client_id, auth.PUBLIC_CLIENT_ID);
  assert.strictEqual(body.scope, "offline_access");
  assert.strictEqual(body.client_secret, undefined, "tado's device flow has no client secret");

  assert.strictEqual(flow.deviceCode, "device-code-1");
  assert.strictEqual(flow.userCode, "ABCD-EFGH");
  assert.strictEqual(flow.verificationUriComplete, "https://login.tado.com/oauth2/device?user_code=ABCD-EFGH");
  assert.strictEqual(flow.intervalMs, 5000);
  assert.ok(flow.expiresAtMs > Date.now());
});

test("deviceAuthorize explains a failure instead of returning an unusable flow", async () => {
  const http = makeFakeHttp(() => ({ status: 400, body: { error: "invalid_client", error_description: "no such client" } }));
  await assert.rejects(() => auth.deviceAuthorize(http), /no such client/);
});

test("pollDeviceToken keeps waiting while tado reports authorization_pending", async () => {
  const http = makeFakeHttp(() => ({ status: 400, body: { error: "authorization_pending" } }));
  const result = await auth.pollDeviceToken(http, "device-code-1");
  assert.deepStrictEqual(result, { status: "pending" });

  const body = formOf(http.requests[0].body);
  assert.strictEqual(body.grant_type, "urn:ietf:params:oauth:grant-type:device_code");
  assert.strictEqual(body.device_code, "device-code-1");
  assert.strictEqual(body.client_id, auth.PUBLIC_CLIENT_ID);
});

test("pollDeviceToken reports slow_down so the caller can back off", async () => {
  const http = makeFakeHttp(() => ({ status: 400, body: { error: "slow_down" } }));
  assert.deepStrictEqual(await auth.pollDeviceToken(http, "device-code-1"), { status: "slow_down" });
});

test("pollDeviceToken returns the tokens with an absolute expiry once the user confirms", async () => {
  const http = makeFakeHttp(() => ({
    status: 200,
    body: { access_token: "access-2", refresh_token: "refresh-2", expires_in: 599, token_type: "bearer", scope: "home.user" },
  }));

  const nowMs = Date.UTC(2026, 0, 1);
  const result = await auth.pollDeviceToken(http, "device-code-1", { nowMs });
  assert.strictEqual(result.status, "ok");
  assert.strictEqual(result.tokens.access_token, "access-2");
  assert.strictEqual(result.tokens.refresh_token, "refresh-2");
  assert.strictEqual(result.tokens.expires_at, Math.floor(nowMs / 1000) + 599);
});

test("pollDeviceToken turns a finished flow into an AuthError with tado's own words", async () => {
  const http = makeFakeHttp(() => ({ status: 400, body: { error: "access_denied", error_description: "The user denied the request" } }));
  await assert.rejects(
    () => auth.pollDeviceToken(http, "device-code-1"),
    (err) => err.name === "AuthError" && /denied/.test(err.message),
  );
});

test("a token response without a lifetime must not read as valid forever", () => {
  const tokens = auth.normalizeTokens({ access_token: "a", refresh_token: "r" }, Date.UTC(2026, 0, 1));
  assert.strictEqual(tokens.expires_at, Math.floor(Date.UTC(2026, 0, 1) / 1000) + 600);
});

test("refreshTokens posts the refresh grant and returns the rotated tokens", async () => {
  const http = makeFakeHttp(() => ({
    status: 200,
    body: { access_token: "access-3", refresh_token: "refresh-3", expires_in: 599, token_type: "bearer" },
  }));

  const tokens = await auth.refreshTokens(http, "refresh-2");

  const request = http.requests[0];
  assert.strictEqual(request.url, `${AUTH_BASE}/token`);
  assert.strictEqual(request.method, "POST");
  const body = formOf(request.body);
  assert.strictEqual(body.grant_type, "refresh_token");
  assert.strictEqual(body.refresh_token, "refresh-2");
  assert.strictEqual(body.client_id, auth.PUBLIC_CLIENT_ID);
  assert.strictEqual(tokens.access_token, "access-3");
  assert.strictEqual(tokens.refresh_token, "refresh-3");
});

test("a rejected refresh token is terminal, a server error is not", async () => {
  const rejected = makeFakeHttp(() => ({
    status: 400,
    body: { error: "invalid_grant", error_description: "The refresh_token is invalid." },
  }));
  await assert.rejects(
    () => auth.refreshTokens(rejected, "stale-refresh"),
    (err) => auth.isAuthError(err) && err.code === "invalid_grant" && /refresh_token is invalid/.test(err.message),
  );

  const unavailable = makeFakeHttp(() => ({ status: 503, body: null }));
  await assert.rejects(
    () => auth.refreshTokens(unavailable, "refresh-2"),
    (err) => !auth.isAuthError(err) && /HTTP 503/.test(err.message),
  );
});

test("refreshing without a stored refresh token says to sign in rather than calling tado", async () => {
  const http = makeFakeHttp(() => ({ status: 500, body: null }));
  await assert.rejects(
    () => auth.refreshTokens(http, ""),
    (err) => auth.isAuthError(err) && err.code === "not_signed_in",
  );
  assert.strictEqual(http.requests.length, 0);
});

test("the client id and endpoints can be overridden from the environment", () => {
  process.env.DOIMUS_TADO_CLIENT_ID = "custom-client";
  process.env.DOIMUS_TADO_AUTH_BASE = "https://auth.example.test/oauth2";
  try {
    assert.strictEqual(auth.clientId(), "custom-client");
    assert.strictEqual(auth.authBase(), "https://auth.example.test/oauth2");
  } finally {
    delete process.env.DOIMUS_TADO_CLIENT_ID;
    delete process.env.DOIMUS_TADO_AUTH_BASE;
  }
  assert.strictEqual(auth.clientId(), auth.PUBLIC_CLIENT_ID);
});
