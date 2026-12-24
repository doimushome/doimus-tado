"use strict";

// The tado cloud API client: token handling around the v2 REST endpoints the
// plugin uses.
//
// Every call is one HTTP request through the injected `http` function (the
// vendored ./http.js in production), so the whole client can be exercised in
// tests by recording those requests instead of making them.

const auth = require("./auth");

const DEFAULT_API_BASE = "https://my.tado.com";
const EXPIRY_MARGIN_SECONDS = 60;
const REQUEST_TIMEOUT_MS = 15000;

function apiBase() {
  return process.env.DOIMUS_TADO_API_BASE || DEFAULT_API_BASE;
}

class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

function createClient({ http, session, log, now, timeoutMs }) {
  if (typeof http !== "function") throw new Error("createClient needs an http function");
  if (!session) throw new Error("createClient needs a session store");

  const clock = typeof now === "function" ? now : () => Date.now();
  const note = typeof log === "function" ? log : () => {};
  const timeout = Number(timeoutMs) > 0 ? Number(timeoutMs) : REQUEST_TIMEOUT_MS;

  // The token pair we last read or wrote. Refreshed tokens replace it.
  let tokens = null;
  let refreshInFlight = null;

  function stored() {
    if (!tokens) tokens = session.load();
    return tokens;
  }

  function fresh(record) {
    if (!record || !record.access_token) return false;
    const expiresAt = Number(record.expires_at);
    if (!Number.isFinite(expiresAt) || expiresAt <= 0) return false;
    return expiresAt - EXPIRY_MARGIN_SECONDS > Math.floor(clock() / 1000);
  }

  // One sign-in at a time: a poll, a command and the setup test can all want a
  // token in the same moment, and tado rotates the refresh token — two
  // refreshes with the same one would fail the second.
  async function ensureToken({ force = false } = {}) {
    const record = stored();
    if (!record || !record.refresh_token) {
      throw new auth.AuthError(
        "not_signed_in",
        'Not signed in to tado — open the plugin settings and tap "Sign in with tado".',
      );
    }
    if (!force && fresh(record)) return record.access_token;
    if (refreshInFlight) return refreshInFlight;

    refreshInFlight = (async () => {
      let next;
      try {
        next = await auth.refreshTokens(http, record.refresh_token, { timeoutMs: timeout });
      } catch (err) {
        if (auth.isAuthError(err)) {
          // The stored sign-in is dead: drop it so status reports "not linked"
          // instead of replaying a token tado has already refused.
          tokens = null;
          session.clear();
        }
        throw err;
      }
      tokens = { ...record, ...next, refresh_token: next.refresh_token || record.refresh_token };
      if (!session.save(tokens)) note("warn", "The refreshed tado session could not be written to disk.");
      return tokens.access_token;
    })();

    try {
      return await refreshInFlight;
    } finally {
      refreshInFlight = null;
    }
  }

  async function readBody(res) {
    if (res.status === 204) return null;
    return res.json().catch(() => null);
  }

  function failure(path, res, body) {
    const detail = body && (body.error_description || body.error || body.message);
    const suffix = detail ? `: ${String(detail).slice(0, 200)}` : "";
    if (res.status === 429) {
      return new ApiError("tado is rate limiting requests (HTTP 429) — waiting for the next poll.", 429);
    }
    return new ApiError(`tado ${path} answered HTTP ${res.status}${suffix}`, res.status);
  }

  async function send(method, path, token, body) {
    const headers = {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    };
    let payload;
    if (body !== undefined && body !== null) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }
    return http(`${apiBase()}${path}`, {
      method,
      headers,
      body: payload,
      signal: AbortSignal.timeout(timeout),
    });
  }

  async function request(method, path, body) {
    let token = await ensureToken();
    let res = await send(method, path, token, body);

    if (res.status === 401) {
      // An access token tado rejects before its nominal expiry: renew once and
      // replay the request.
      token = await ensureToken({ force: true });
      res = await send(method, path, token, body);
      if (res.status === 401) {
        throw new auth.AuthError(
          "unauthorized",
          'tado rejected the access token. Open the plugin settings and tap "Sign in with tado" again.',
        );
      }
    }

    const parsed = await readBody(res);
    if (!res.ok) throw failure(path, res, parsed);
    return parsed;
  }

  async function getMe(tokenOverride) {
    // The sign-in flow checks the account it just authorized before storing it,
    // so it needs the call without going through the session.
    if (tokenOverride) {
      const res = await send("GET", "/api/v2/me", tokenOverride);
      const body = await readBody(res);
      if (!res.ok) throw failure("/api/v2/me", res, body);
      return body;
    }
    return request("GET", "/api/v2/me");
  }

  async function getZones(homeId) {
    const body = await request("GET", `/api/v2/homes/${homeId}/zones`);
    return Array.isArray(body) ? body : [];
  }

  // One call for every zone of a home: `{ zoneStates: { "<zoneId>": state } }`.
  async function getZoneStates(homeId) {
    const body = await request("GET", `/api/v2/homes/${homeId}/zoneStates`);
    return (body && body.zoneStates) || {};
  }

  async function getZoneCapabilities(homeId, zoneId) {
    return request("GET", `/api/v2/homes/${homeId}/zones/${zoneId}/capabilities`);
  }

  async function setZoneOverlay(homeId, zoneId, payload) {
    return request("PUT", `/api/v2/homes/${homeId}/zones/${zoneId}/overlay`, payload);
  }

  // Back to tado's own schedule: drop the manual overlay.
  async function clearZoneOverlay(homeId, zoneId) {
    return request("DELETE", `/api/v2/homes/${homeId}/zones/${zoneId}/overlay`);
  }

  function hasSession() {
    const record = stored();
    return Boolean(record && record.refresh_token);
  }

  return {
    hasSession,
    ensureToken,
    getMe,
    getZones,
    getZoneStates,
    getZoneCapabilities,
    setZoneOverlay,
    clearZoneOverlay,
  };
}

module.exports = { createClient, apiBase, ApiError, EXPIRY_MARGIN_SECONDS };
