"use strict";

// Doimus plugin for tado smart thermostats and hot water, through tado's cloud
// API. There is no documented local API for the tado starter kit, so the cloud
// is the only way to reach these zones.
//
// Two shapes of zone are registered:
//   HEATING   → a `thermostat` (temperature, humidity, target, heating state)
//   HOT_WATER → a `water_heater` (on/off and its setpoint)
//
// The sign-in is tado's OAuth device-authorization flow: the user confirms a
// code on tado.com in their browser, the hub keeps the resulting refresh token
// in DOIMUS_DATA and renews it on its own. See auth.js.

const auth = require("./auth");
const mapping = require("./mapping");
const session = require("./session");
const { createClient } = require("./client");
const { httpFetch } = require("./http");

const DEFAULT_POLL_SECONDS = 60;
const MIN_POLL_SECONDS = 15;
const MAX_POLL_SECONDS = 600;
const MAX_POLL_MS = MAX_POLL_SECONDS * 1000;
const ZONES_REFRESH_MS = 30 * 60 * 1000;
const RESTART_DELAY_MS = 500;

let active = null;
let savedApi = null;
let disposeCommand = null;
let disposeAction = null;
let restartTimer = null;

// The HTTP function every tado request goes through. Swapped in tests.
let httpImpl = httpFetch;

// The API client factory. Swapped in tests.
let transportFactory = defaultTransport;

// A check of the account that has just been authorized (the /me identity), and
// the poll that waits for the user to confirm the code.
let signIn = { pending: null, error: null, timer: null };

function log(level, message) {
  if (savedApi && typeof savedApi.log === "function") {
    savedApi.log(level, `[tado] ${message}`);
  }
}

function defaultTransport(config, context) {
  const ctx = context || {};
  return createClient({
    http: httpImpl,
    session: ctx.session || session,
    log: ctx.log || log,
  });
}

// ── Test seams ───────────────────────────────────────────────────────────────
// Never called by the hub.

function __setHttp(fn) {
  httpImpl = fn || httpFetch;
}

function __setTransport(factory) {
  transportFactory = factory || defaultTransport;
}

function __pollOnce() {
  return active ? refresh(active) : Promise.resolve();
}

function __pollSignIn() {
  return pollSignIn();
}

function __resetSignIn() {
  clearSignInTimer();
  signIn.pending = null;
  signIn.error = null;
}

// ── Polling ──────────────────────────────────────────────────────────────────

function pollBaseMs(config) {
  const seconds = Number((config || {}).poll_seconds);
  const bounded = Math.min(
    MAX_POLL_SECONDS,
    Math.max(MIN_POLL_SECONDS, Number.isFinite(seconds) && seconds > 0 ? seconds : DEFAULT_POLL_SECONDS),
  );
  return bounded * 1000;
}

function schedule(state, delayMs) {
  if (!state || state.stopped) return;
  // Always drop the previous timer: a poll started from a command or a manual
  // refresh must not leave a second chain running.
  if (state.timer) clearTimeout(state.timer);
  state.timer = setTimeout(() => {
    state.timer = null;
    refresh(state).catch((err) => log("warn", `tado poll crashed: ${err.message}`));
  }, delayMs);
  state.timer.unref();
}

async function refresh(state) {
  if (!state || state.inflight || state.stopped) return;
  state.inflight = true;
  try {
    await pollOnce(state);
    state.backoff = state.baseMs;
  } catch (err) {
    if (auth.isAuthError(err)) {
      handleAuthFailure(state, err);
      return;
    }
    log("warn", `tado poll failed: ${err.message}`);
    markAllOffline(state);
    state.backoff = Math.min(state.backoff * 2, MAX_POLL_MS);
  } finally {
    state.inflight = false;
    if (!state.stopped) schedule(state, state.backoff);
  }
}

function markAllOffline(state) {
  for (const [deviceId] of state.devices) {
    state.api.updateDeviceState(deviceId, { online: false });
  }
}

function handleAuthFailure(state, err) {
  state.stopped = true;
  if (state.timer) {
    clearTimeout(state.timer);
    state.timer = null;
  }
  log("error", `tado sign-in is no longer valid: ${err.message}`);
  if (state.reportedAuth === err.code) return;
  state.reportedAuth = err.code;
  const api = state.api;
  if (api && typeof api.reportWarning === "function") {
    api.reportWarning(
      err.code === "not_signed_in" ? "tado_not_signed_in" : "tado_sign_in_expired",
      'The tado sign-in expired. Open the plugin settings and tap "Sign in with tado" again.',
    );
  }
}

async function pollOnce(state) {
  const now = Date.now();
  // The zone list changes only when the user edits the home in the tado app, so
  // it is re-read on a slow cycle; the states are read every poll.
  if (!state.homes.length || now - state.zonesFetchedAt > ZONES_REFRESH_MS) {
    await discover(state);
  }
  if (!state.homes.length) return;

  for (const home of state.homes) {
    let states;
    try {
      states = await state.client.getZoneStates(home.id);
    } catch (err) {
      if (auth.isAuthError(err)) throw err;
      log("warn", `tado home ${home.name || home.id}: ${err.message}`);
      for (const [deviceId, entry] of state.devices) {
        if (entry.homeId === home.id) state.api.updateDeviceState(deviceId, { online: false });
      }
      continue;
    }
    for (const [deviceId, entry] of state.devices) {
      if (entry.homeId !== home.id) continue;
      const zoneState = states[String(entry.zoneId)];
      if (!zoneState) {
        // The zone was listed but has no state yet (a freshly added room).
        if (entry.registered) state.api.updateDeviceState(deviceId, { online: false });
        continue;
      }
      await publish(state, entry, zoneState);
    }
  }
}

async function publish(state, entry, zoneState) {
  const bounds = await boundsFor(state, entry);
  const flags = mapping.flagsFor(zoneState);
  const next = mapping.zoneStateToState(zoneState, entry.zoneType, bounds);
  const signature = [
    entry.zoneType,
    flags.temperature,
    flags.humidity,
    flags.heatingPower,
    bounds.min,
    bounds.max,
    bounds.step,
  ].join("|");

  entry.flags = flags;
  entry.state = { ...(entry.state || {}), ...next };
  if (signature !== entry.signature) {
    entry.signature = signature;
    entry.registered = true;
    state.api.registerDevice(mapping.registration(entry, flags, bounds, entry.state));
  }
  state.api.updateDeviceState(entry.deviceId, next);
}

async function boundsFor(state, entry) {
  if (entry.bounds) return entry.bounds;
  let capabilities = null;
  try {
    capabilities = await state.client.getZoneCapabilities(entry.homeId, entry.zoneId);
  } catch (err) {
    if (auth.isAuthError(err)) throw err;
    log("warn", `tado zone ${entry.name}: could not read its limits (${err.message}); using the tado defaults`);
  }
  const bounds = mapping.boundsFor(entry.zoneType, capabilities);
  // Limits do not change at runtime, so they are read once. A failed read is
  // retried on the next poll.
  if (capabilities) {
    entry.capabilities = capabilities;
    entry.bounds = bounds;
  }
  return bounds;
}

// Read the account's homes and their zones, and rebuild the device map. Pruning
// happens in the same replacement, so a removed zone cannot leave a stale entry
// behind.
async function discover(state) {
  const me = await state.client.getMe();
  const homes = me && Array.isArray(me.homes) ? me.homes : [];
  const previous = state.devices;
  const devices = new Map();

  for (const home of homes) {
    const zones = await state.client.getZones(home.id);
    for (const zone of zones || []) {
      const zoneType = mapping.zoneTypeOf(zone);
      if (!zoneType) continue; // AIR_CONDITIONING zones are not covered by this plugin yet.
      if (zoneType === mapping.ZONE_HOT_WATER && state.config.hide_hot_water) continue;
      const deviceId = mapping.deviceId(home.id, zone.id);
      const prior = previous.get(deviceId);
      devices.set(deviceId, {
        deviceId,
        homeId: home.id,
        homeName: home.name || "",
        zoneId: zone.id,
        zoneName: zone.name || `Zone ${zone.id}`,
        name: mapping.deviceName(home, zone, homes.length),
        zoneType,
        capabilities: prior ? prior.capabilities : null,
        bounds: prior ? prior.bounds : null,
        signature: prior ? prior.signature : null,
        registered: prior ? prior.registered : false,
        state: prior ? prior.state : null,
        flags: prior ? prior.flags : null,
      });
    }
  }

  state.devices = devices;
  state.homes = homes;
  state.zonesFetchedAt = Date.now();
  state.deviceCount = devices.size;
  if (!homes.length) {
    log("warn", "The tado account has no homes — nothing to register.");
  } else {
    log("info", `Found ${devices.size} zone(s) across ${homes.length} home(s)`);
  }
}

// ── Commands ─────────────────────────────────────────────────────────────────

async function handleCommand(deviceId, key, value) {
  const state = active;
  if (!state || !state.client) return;
  const entry = state.devices.get(deviceId);
  if (!entry) return;

  let plan;
  try {
    plan = mapping.commandFor({
      zoneType: entry.zoneType,
      key,
      value,
      bounds: entry.bounds || mapping.boundsFor(entry.zoneType, entry.capabilities),
      current: entry.state || {},
      flags: entry.flags || {},
    });
    if (!plan) return;

    if (plan.action === "resume") {
      await state.client.clearZoneOverlay(entry.homeId, entry.zoneId);
    } else {
      await state.client.setZoneOverlay(entry.homeId, entry.zoneId, plan.payload);
    }
    if (plan.optimistic && Object.keys(plan.optimistic).length) {
      entry.state = { ...(entry.state || {}), ...plan.optimistic };
      state.api.updateDeviceState(deviceId, plan.optimistic);
    }
  } catch (err) {
    log("error", `tado ${key} on ${entry.name} failed: ${err.message}`);
    if (auth.isAuthError(err)) handleAuthFailure(state, err);
  }
}

// ── Sign-in ──────────────────────────────────────────────────────────────────

function clearSignInTimer() {
  if (signIn.timer) {
    clearTimeout(signIn.timer);
    signIn.timer = null;
  }
}

function scheduleSignInPoll(delayMs) {
  clearSignInTimer();
  signIn.timer = setTimeout(() => {
    signIn.timer = null;
    pollSignIn().catch((err) => log("warn", `tado sign-in check failed: ${err.message}`));
  }, delayMs);
  signIn.timer.unref();
}

function signInMessage(pending) {
  const code = pending.userCode ? ` and check the code ${pending.userCode}` : "";
  return `Open ${pending.url} in a browser, sign in to tado${code}. This sheet finishes on its own once tado confirms.`;
}

async function pollSignIn() {
  const pending = signIn.pending;
  if (!pending) return;
  if (Date.now() >= pending.expiresAt) {
    clearSignInTimer();
    signIn.pending = null;
    signIn.error = "The tado sign-in code expired. Tap Sign in with tado again.";
    return;
  }

  let result;
  try {
    result = await auth.pollDeviceToken(httpImpl, pending.deviceCode);
  } catch (err) {
    if (auth.isAuthError(err)) {
      clearSignInTimer();
      signIn.pending = null;
      signIn.error = err.message;
      return;
    }
    // A network blip must not abandon a flow the user is halfway through: keep
    // polling until the code expires.
    log("warn", `tado sign-in check failed (${err.message}); retrying`);
    scheduleSignInPoll(pending.intervalMs);
    return;
  }

  if (result.status === "pending") {
    scheduleSignInPoll(pending.intervalMs);
    return;
  }
  if (result.status === "slow_down") {
    pending.intervalMs += 5000;
    scheduleSignInPoll(pending.intervalMs);
    return;
  }

  clearSignInTimer();
  const tokens = result.tokens;
  if (pending.email) {
    // tado's device page confirms whichever account is signed in to tado.com,
    // so a browser signed in to a different account would silently link the
    // wrong one. The email typed in the sheet is the guard against that.
    try {
      const matches = await checkIdentity(tokens.access_token, pending.email);
      if (!matches) {
        signIn.pending = null;
        signIn.error =
          `tado authorized a different account than ${pending.email}. Sign out of tado.com (or use a private window) and tap Sign in with tado again.`;
        return;
      }
    } catch (err) {
      signIn.pending = null;
      signIn.error = `tado sign-in could not be verified: ${err.message}`;
      return;
    }
  }

  if (!session.save(tokens)) {
    log("warn", "The tado session could not be written to the data directory — the sign-in will not survive a restart.");
  }
  signIn.pending = null;
  signIn.error = null;
  log("info", "Signed in to tado");
  scheduleRestart();
}

// true when the account matches, false when it does not, throws on an error we
// cannot read as a mismatch.
async function checkIdentity(accessToken, email) {
  const api = savedApi;
  const config = (active && active.config) || (api && api.getConfig && api.getConfig()) || {};
  const client = transportFactory(config, { log, session });
  const me = await client.getMe(accessToken);
  const actual = String((me && (me.email || me.username)) || "").toLowerCase();
  if (!actual) return true;
  return actual === String(email).toLowerCase();
}

function scheduleRestart() {
  if (restartTimer) clearTimeout(restartTimer);
  restartTimer = setTimeout(() => {
    restartTimer = null;
    const api = savedApi;
    if (!api) return;
    const config = (active && active.config) || api.getConfig() || {};
    try {
      stop();
      start(config, api);
    } catch (err) {
      log("error", `tado could not restart after sign-in: ${err.message}`);
    }
  }, RESTART_DELAY_MS);
  restartTimer.unref();
}

// ── Setup actions ────────────────────────────────────────────────────────────

function tadoStatus() {
  if (signIn.pending) return { state: "waiting", qr: signIn.pending.url };
  if (session.load()) return { state: "linked", deviceCount: active ? active.deviceCount : 0 };
  if (signIn.error) return { state: "error", error: signIn.error };
  return { state: "waiting" };
}

async function tadoLogin(params) {
  const email = String((params && (params.email || params.username)) || "").trim();

  if (signIn.pending && Date.now() < signIn.pending.expiresAt) {
    return { ok: true, message: signInMessage(signIn.pending) };
  }

  clearSignInTimer();
  signIn.pending = null;
  signIn.error = null;

  let flow;
  try {
    flow = await auth.deviceAuthorize(httpImpl);
  } catch (err) {
    signIn.error = err.message;
    return { ok: false, message: `tado sign-in could not start: ${err.message}` };
  }

  const url = flow.verificationUriComplete || flow.verificationUri;
  if (!url) {
    signIn.error = "tado did not return a sign-in address.";
    return { ok: false, message: `tado sign-in could not start: ${signIn.error}` };
  }

  signIn.pending = {
    deviceCode: flow.deviceCode,
    userCode: flow.userCode,
    url,
    email,
    intervalMs: flow.intervalMs,
    expiresAt: flow.expiresAtMs,
  };
  scheduleSignInPoll(flow.intervalMs);
  log("info", `Sign-in requested — open ${url}`);
  return { ok: true, message: signInMessage(signIn.pending) };
}

async function testConfig(api) {
  const config = api.getConfig() || {};
  if (!session.load()) {
    return {
      ok: false,
      message: 'Not signed in to tado yet — tap "Sign in with tado" above and finish the browser step.',
    };
  }

  let client;
  try {
    client = transportFactory(config, { log, session });
  } catch (err) {
    return { ok: false, message: `tado could not be reached: ${err.message}` };
  }

  try {
    const me = await client.getMe();
    const homes = (me && Array.isArray(me.homes) ? me.homes : []).slice();
    let zones = 0;
    for (const home of homes) {
      const list = await client.getZones(home.id);
      zones += (list || []).filter((zone) => mapping.zoneTypeOf(zone)).length;
    }
    const who = me && me.email ? ` as ${me.email}` : "";
    const homeWord = homes.length === 1 ? "home" : "homes";
    const zoneWord = zones === 1 ? "zone" : "zones";
    return { ok: true, message: `Signed in to tado${who} — ${zones} ${zoneWord} in ${homes.length} ${homeWord}.` };
  } catch (err) {
    return { ok: false, message: err.message || String(err) };
  }
}

// The "re-read now" escape hatch the app offers on a device screen: read the
// whole account once instead of waiting for the next poll.
async function refreshNow() {
  const state = active;
  if (!state || state.stopped || !state.client) {
    return {
      ok: false,
      message: 'Not signed in to tado yet — tap "Sign in with tado" above and finish the browser step.',
    };
  }
  await refresh(state);
  const count = state.devices.size;
  return { ok: true, message: `Refreshed ${count} zone${count === 1 ? "" : "s"} from tado.` };
}

function wireActions(api) {
  return api.onAction(async (action, params = {}) => {
    if (action === "tado.status") return tadoStatus();
    if (action === "tado.login") return tadoLogin(params || {});
    if (action === "tado.refresh") return refreshNow();
    if (action === "testConfig") return testConfig(api);
    throw new Error(`unknown action: ${action}`);
  });
}

// ── Lifecycle ────────────────────────────────────────────────────────────────

function start(config, api) {
  savedApi = api;
  disposeAction = wireActions(api);

  const cfg = config && typeof config === "object" ? config : api.getConfig() || {};
  active = {
    api,
    config: cfg,
    client: null,
    homes: [],
    devices: new Map(),
    zonesFetchedAt: 0,
    deviceCount: 0,
    timer: null,
    baseMs: pollBaseMs(cfg),
    backoff: pollBaseMs(cfg),
    inflight: false,
    stopped: true,
    reportedAuth: null,
  };

  // onCommand returns a disposer — keep it so a re-start() after setConfig()
  // does not leave the previous handler attached.
  disposeCommand = api.onCommand((deviceId, key, value) => handleCommand(deviceId, key, value));

  if (!session.load()) {
    log("warn", 'Not signed in to tado yet — open the plugin settings and tap "Sign in with tado".');
    return;
  }

  try {
    active.client = transportFactory(cfg, { log, session });
  } catch (err) {
    log("error", `tado could not start: ${err.message}`);
    return;
  }

  active.stopped = false;
  schedule(active, 0);
}

function setConfig(config) {
  const api = savedApi || (active && active.api);
  if (!api) return;
  stop();
  start(config, api);
}

function stop() {
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  if (active) {
    // The teardown guard a late refresh() checks before arming another timer.
    active.stopped = true;
    if (active.timer) clearTimeout(active.timer);
    active.timer = null;
    active = null;
  }
  if (disposeCommand) {
    disposeCommand();
    disposeCommand = null;
  }
  if (disposeAction) {
    disposeAction();
    disposeAction = null;
  }
  savedApi = null;
  // A sign-in that is waiting for the browser is deliberately left alone: the
  // user may be in the middle of it while the hub saves the config. It times
  // itself out (tado's code lives five minutes) and its timer is unref'd.
}

module.exports = {
  start,
  setConfig,
  stop,
  __setHttp,
  __setTransport,
  __pollOnce,
  __pollSignIn,
  __resetSignIn,
};
