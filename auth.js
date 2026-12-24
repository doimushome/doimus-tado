"use strict";

// The tado OAuth device-authorization flow and token refresh.
//
// tado publishes one public OAuth client for its web/app clients. It has no
// client secret: the sign-in is the RFC 8628 device-authorization grant, where
// the user opens a tado page in a browser and confirms the code shown by the
// hub. There is no endpoint that accepts an email and password for this client
// — the OAuth password grant is disabled on it — so this plugin never asks for
// or stores a password.
//
// Nothing here touches the filesystem or the network directly: the caller
// passes the HTTP function (see ./http.js), which keeps the protocol testable.

// Public tado OAuth client id used by the device-authorization flow. It is
// printed in tado's own clients and in every open-source tado integration; it
// is not a secret and no client secret accompanies it. Override with
// DOIMUS_TADO_CLIENT_ID only if tado ever rotates it.
const PUBLIC_CLIENT_ID = "1bb50063-6b0c-4d11-bd99-387f4a91cc46";

const DEFAULT_AUTH_BASE = "https://login.tado.com/oauth2";
const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_EXPIRES_IN_SECONDS = 600;
const SCOPE = "offline_access";

class AuthError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "AuthError";
    this.code = code;
  }
}

// `code` values the rest of the plugin reacts to: the session is gone and the
// user has to sign in again. A network failure is deliberately NOT one of
// them — it must not throw away a working refresh token.
const AUTH_CODES = ["not_signed_in", "invalid_grant", "unauthorized"];

function clientId() {
  return process.env.DOIMUS_TADO_CLIENT_ID || PUBLIC_CLIENT_ID;
}

function authBase() {
  return process.env.DOIMUS_TADO_AUTH_BASE || DEFAULT_AUTH_BASE;
}

function isAuthError(error) {
  if (!error) return false;
  if (error.name === "AuthError") return true;
  return typeof error.code === "string" && AUTH_CODES.includes(error.code);
}

function form(params) {
  return new URLSearchParams(params).toString();
}

function headers() {
  return {
    "Content-Type": "application/x-www-form-urlencoded",
    Accept: "application/json",
  };
}

function signalFor(timeoutMs) {
  return AbortSignal.timeout(Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_TIMEOUT_MS);
}

function describe(body, status) {
  if (body && (body.error_description || body.error)) {
    return String(body.error_description || body.error);
  }
  return `tado answered HTTP ${status}`;
}

async function readJson(res) {
  return res.json().catch(() => null);
}

// Exchange the response body for the session token record we persist.
function normalizeTokens(body, nowMs) {
  const expiresIn = Number(body.expires_in);
  const lifetime = Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn : DEFAULT_EXPIRES_IN_SECONDS;
  return {
    access_token: String(body.access_token || ""),
    refresh_token: String(body.refresh_token || ""),
    token_type: String(body.token_type || "bearer"),
    scope: String(body.scope || ""),
    // Always an absolute expiry: a missing lifetime must not read as "valid
    // forever".
    expires_at: Math.floor((Number.isFinite(nowMs) ? nowMs : Date.now()) / 1000) + lifetime,
  };
}

// POST /device_authorize — start a sign-in: the user opens `verificationUri`
// in a browser, types `userCode` (or follows the complete URL, which carries
// it) and the hub polls for the token.
async function deviceAuthorize(http, options = {}) {
  const res = await http(`${authBase()}/device_authorize`, {
    method: "POST",
    headers: headers(),
    body: form({ client_id: clientId(), scope: SCOPE }),
    signal: signalFor(options.timeoutMs),
  });
  const body = await readJson(res);
  if (!res.ok || !body || !body.device_code) {
    throw new AuthError("sign_in_failed", `tado did not start a sign-in: ${describe(body, res.status)}`);
  }
  return {
    deviceCode: String(body.device_code),
    userCode: String(body.user_code || ""),
    verificationUri: String(body.verification_uri || ""),
    verificationUriComplete: String(body.verification_uri_complete || body.verification_uri || ""),
    intervalMs: (Number(body.interval) > 0 ? Number(body.interval) : 5) * 1000,
    expiresAtMs: Date.now() + (Number(body.expires_in) > 0 ? Number(body.expires_in) : 300) * 1000,
  };
}

// POST /token with the device code. Resolves `{ status: "pending" }` while the
// user has not confirmed, `{ status: "slow_down" }` when tado asks for a longer
// interval, `{ status: "ok", tokens }` once the code was exchanged, and throws
// an AuthError for a flow that ended (access_denied, expired_token).
async function pollDeviceToken(http, deviceCode, options = {}) {
  if (!deviceCode) throw new AuthError("sign_in_failed", "No tado sign-in is in progress.");
  const res = await http(`${authBase()}/token`, {
    method: "POST",
    headers: headers(),
    body: form({
      client_id: clientId(),
      device_code: deviceCode,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    }),
    signal: signalFor(options.timeoutMs),
  });
  const body = await readJson(res);
  if (res.ok && body && body.access_token) {
    return { status: "ok", tokens: normalizeTokens(body, options.nowMs) };
  }
  const error = body && body.error;
  if (error === "authorization_pending") return { status: "pending" };
  if (error === "slow_down") return { status: "slow_down" };
  throw new AuthError(
    "sign_in_failed",
    `tado sign-in did not finish: ${describe(body, res.status)}`,
  );
}

// POST /token with the refresh token. tado rotates the refresh token on every
// refresh, so the caller must persist what comes back.
async function refreshTokens(http, refreshToken, options = {}) {
  if (!refreshToken) {
    throw new AuthError("not_signed_in", 'Not signed in to tado — open the plugin settings and tap "Sign in with tado".');
  }
  const res = await http(`${authBase()}/token`, {
    method: "POST",
    headers: headers(),
    body: form({
      client_id: clientId(),
      grant_type: "refresh_token",
      refresh_token: refreshToken,
    }),
    signal: signalFor(options.timeoutMs),
  });
  const body = await readJson(res);
  if (res.ok && body && body.access_token) {
    return normalizeTokens(body, options.nowMs);
  }
  // tado answers a refresh token it will not accept (expired, rotated away,
  // revoked) with 400 invalid_grant. That is terminal: the user has to sign in
  // again. Anything else (5xx, rate limit) is transient and must keep the
  // stored refresh token.
  if (res.status === 400 || res.status === 401) {
    throw new AuthError(
      "invalid_grant",
      `tado no longer accepts the stored sign-in (${describe(body, res.status)}). Open the plugin settings and tap "Sign in with tado" again.`,
    );
  }
  throw new Error(`tado token refresh failed: ${describe(body, res.status)}`);
}

module.exports = {
  PUBLIC_CLIENT_ID,
  AuthError,
  isAuthError,
  clientId,
  authBase,
  deviceAuthorize,
  pollDeviceToken,
  refreshTokens,
  normalizeTokens,
};
