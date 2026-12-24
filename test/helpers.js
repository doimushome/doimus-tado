"use strict";

// Shared fakes for the test suite: a hub API that records calls, a fake tado
// transport that records the API calls the plugin makes, and a fake HTTP
// function that records the raw requests the client sends. No test touches the
// network.

function makeFakeApi(config = {}) {
  const api = {
    config,
    registered: [],
    updates: [],
    logs: [],
    warnings: [],
    disposed: 0,
    commandHandler: null,
    actionHandler: null,
    log(level, message) {
      api.logs.push({ level, message });
    },
    registerDevice(device) {
      api.registered.push(device);
    },
    updateDeviceState(deviceId, state) {
      api.updates.push({ deviceId, state });
    },
    reportWarning(code, message) {
      api.warnings.push({ code, message });
    },
    getConfig() {
      return api.config;
    },
    onCommand(handler) {
      api.commandHandler = handler;
      return () => {
        if (api.commandHandler === handler) api.commandHandler = null;
        api.disposed += 1;
      };
    },
    onAction(handler) {
      api.actionHandler = handler;
      return () => {
        if (api.actionHandler === handler) api.actionHandler = null;
        api.disposed += 1;
      };
    },
    devices(id) {
      return api.registered.filter((device) => device.id === id);
    },
    lastUpdate(deviceId) {
      return api.updates.filter((update) => update.deviceId === deviceId).at(-1);
    },
    stateFor(deviceId) {
      return api.updates
        .filter((update) => update.deviceId === deviceId)
        .reduce((state, update) => ({ ...state, ...update.state }), {});
    },
  };
  return api;
}

// ── tado zone state fixtures ─────────────────────────────────────────────────
// Written from the field names of tado's v2 API (setting, overlay, link,
// activityDataPoints, sensorDataPoints); the numbers are our own.

function heatingState({
  power = "ON",
  target = 21,
  inside = 19.5,
  humidity = 47.5,
  heatingPower = 40,
  link = "ONLINE",
  overlayType = "MANUAL",
} = {}) {
  const state = {
    tadoMode: "HOME",
    setting: {
      type: "HEATING",
      power,
      temperature: power === "ON" && target !== null ? { celsius: target, fahrenheit: Math.round((target * 1.8 + 32) * 100) / 100 } : null,
    },
    overlayType: power === "ON" ? overlayType : "MANUAL",
    overlay: null,
    link: { state: link },
    activityDataPoints: {},
    sensorDataPoints: {},
  };
  if (heatingPower !== null) {
    state.activityDataPoints.heatingPower = { type: "PERCENTAGE", percentage: heatingPower };
  }
  if (inside !== null) {
    state.sensorDataPoints.insideTemperature = {
      celsius: inside,
      fahrenheit: Math.round((inside * 1.8 + 32) * 100) / 100,
      type: "TEMPERATURE",
      precision: { celsius: 0.1, fahrenheit: 0.1 },
    };
  }
  if (humidity !== null) {
    state.sensorDataPoints.humidity = { type: "PERCENTAGE", percentage: humidity };
  }
  return state;
}

function hotWaterState({ power = "ON", target = 55, heatingPower = null, link = "ONLINE", inside = null } = {}) {
  const state = {
    tadoMode: "HOME",
    setting: {
      type: "HOT_WATER",
      power,
      temperature: power === "ON" && target !== null ? { celsius: target, fahrenheit: Math.round((target * 1.8 + 32) * 100) / 100 } : null,
    },
    overlayType: null,
    overlay: null,
    link: { state: link },
    activityDataPoints: {},
    sensorDataPoints: {},
  };
  if (heatingPower !== null) {
    state.activityDataPoints.heatingPower = { type: "PERCENTAGE", percentage: heatingPower };
  }
  if (inside !== null) {
    state.sensorDataPoints.insideTemperature = {
      celsius: inside,
      fahrenheit: Math.round((inside * 1.8 + 32) * 100) / 100,
      type: "TEMPERATURE",
    };
  }
  return state;
}

const HEATING_CAPABILITIES = {
  type: "HEATING",
  temperatures: { celsius: { min: 5, max: 25, step: 0.1 }, fahrenheit: { min: 41, max: 77, step: 0.1 } },
};

const HOT_WATER_CAPABILITIES = {
  type: "HOT_WATER",
  temperatures: { celsius: { min: 30, max: 65, step: 0.1 }, fahrenheit: { min: 86, max: 149, step: 0.1 } },
};

// `account` is the /api/v2/me reply; `zones` is keyed by home id; `states` is
// keyed by home id and then by zone id, and is what the fake returns from
// zoneStates — a test can mutate it between polls.
function makeFakeTransport({
  email = "user@example.com",
  homes = [{ id: 101, name: "Home" }],
  zones = { 101: [{ id: 1, name: "Living room", type: "HEATING" }] },
  states = { 101: { 1: heatingState() } },
  capabilities = {},
  fail = null,
  failOn = null,
} = {}) {
  const calls = [];
  const transport = {
    calls,
    email,
    homes,
    zones,
    states,
    capabilities,
    fail,
    failOn,
    failError: null,
    meOverride: null,
    raise(error) {
      throw error;
    },
    async getMe(tokenOverride) {
      calls.push(tokenOverride ? ["getMeWithToken", tokenOverride] : ["getMe"]);
      if (transport.meOverride) return transport.meOverride;
      if (transport.failError) throw transport.failError;
      if (transport.fail && !transport.failOn) throw new Error(transport.fail);
      return { email: transport.email, username: String(transport.email).split("@")[0], homes: transport.homes };
    },
    async getZones(homeId) {
      calls.push(["getZones", homeId]);
      if (transport.failError) throw transport.failError;
      if (transport.fail && !transport.failOn) throw new Error(transport.fail);
      return transport.zones[homeId] || [];
    },
    async getZoneStates(homeId) {
      calls.push(["getZoneStates", homeId]);
      if (transport.failError) throw transport.failError;
      if (transport.fail && !transport.failOn) throw new Error(transport.fail);
      return transport.states[homeId] || {};
    },
    async getZoneCapabilities(homeId, zoneId) {
      calls.push(["getZoneCapabilities", homeId, zoneId]);
      if (transport.failError) throw transport.failError;
      if (transport.fail && transport.failOn === "capabilities") throw new Error(transport.fail);
      const listed = transport.capabilities[`${homeId}:${zoneId}`];
      if (listed !== undefined) return listed;
      const zone = (transport.zones[homeId] || []).find((entry) => entry.id === zoneId);
      if (zone && String(zone.type).toUpperCase() === "HOT_WATER") return HOT_WATER_CAPABILITIES;
      return HEATING_CAPABILITIES;
    },
    async setZoneOverlay(homeId, zoneId, payload) {
      calls.push(["setZoneOverlay", homeId, zoneId, payload]);
      if (transport.failError) throw transport.failError;
      if (transport.fail && transport.failOn === "overlay") throw new Error(transport.fail);
      return {};
    },
    async clearZoneOverlay(homeId, zoneId) {
      calls.push(["clearZoneOverlay", homeId, zoneId]);
      if (transport.failError) throw transport.failError;
      if (transport.fail && transport.failOn === "overlay") throw new Error(transport.fail);
      return {};
    },
  };
  return transport;
}

// An error shaped like the ones ./auth.js throws, for testing the auth-failure
// paths of the plugin.
function authError(code, message) {
  const error = new Error(message || `auth error ${code}`);
  error.name = "AuthError";
  error.code = code;
  return error;
}

// A fake HTTP function for the client/auth tests: `handler(request)` returns
// `{ status, body }`. Every request is recorded.
function makeFakeHttp(handler) {
  const requests = [];
  const http = async (url, init = {}) => {
    const request = {
      url,
      method: init.method || "GET",
      headers: init.headers || {},
      body: init.body,
      signal: init.signal,
    };
    requests.push(request);
    const reply = (await handler(request)) || { status: 500, body: null };
    return {
      ok: reply.status >= 200 && reply.status < 300,
      status: reply.status,
      json: async () => reply.body,
    };
  };
  http.requests = requests;
  return http;
}

function formOf(body) {
  const params = new URLSearchParams(String(body || ""));
  const out = {};
  for (const [key, value] of params.entries()) out[key] = value;
  return out;
}

module.exports = {
  makeFakeApi,
  makeFakeTransport,
  makeFakeHttp,
  authError,
  formOf,
  heatingState,
  hotWaterState,
  HEATING_CAPABILITIES,
  HOT_WATER_CAPABILITIES,
};
