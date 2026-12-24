"use strict";

// The plugin lifecycle: registration, polling, commands, the setup actions and
// the sign-in flow. The hub API and the tado API client are both fakes that
// record what the plugin asked them for; no test touches the network and the
// session file lands in a temporary directory.

const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const plugin = require("../index");
const session = require("../session");
const {
  makeFakeApi,
  makeFakeTransport,
  makeFakeHttp,
  authError,
  formOf,
  heatingState,
  hotWaterState,
} = require("./helpers");

const AUTH_BASE = "https://login.tado.com/oauth2";
const CONFIG = { poll_seconds: 600 };

let dataDir;
const previousDataDir = process.env.DOIMUS_DATA;

before(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "doimus-tado-plugin-"));
  process.env.DOIMUS_DATA = dataDir;
});

after(() => {
  plugin.stop();
  plugin.__setTransport(null);
  plugin.__setHttp(null);
  plugin.__resetSignIn();
  session.__setSessionPath(null);
  if (previousDataDir === undefined) delete process.env.DOIMUS_DATA;
  else process.env.DOIMUS_DATA = previousDataDir;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(() => {
  plugin.stop();
  plugin.__setTransport(null);
  plugin.__setHttp(null);
  plugin.__resetSignIn();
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

const TWO_ZONES = {
  zones: {
    101: [
      { id: 1, name: "Living room", type: "HEATING" },
      { id: 2, name: "Hot water", type: "HOT_WATER" },
      { id: 3, name: "Loft AC", type: "AIR_CONDITIONING" },
    ],
  },
  states: {
    101: {
      1: heatingState(),
      2: hotWaterState(),
    },
  },
};

function startWith(transport, config = CONFIG, { signedIn = true } = {}) {
  if (signedIn && !session.load()) storeSession();
  const api = makeFakeApi(config);
  plugin.__setTransport(() => transport);
  plugin.start(config, api);
  return api;
}

// ── Registration and state ───────────────────────────────────────────────────

test("registers a thermostat per heating zone and a water heater per hot-water zone", async () => {
  const transport = makeFakeTransport({ ...TWO_ZONES, homes: [{ id: 101, name: "Home" }] });
  const api = startWith(transport);

  await plugin.__pollOnce();

  assert.deepStrictEqual(
    api.registered.map((device) => device.id),
    ["tado-101-1", "tado-101-2"],
    "the AIR_CONDITIONING zone is not covered yet, so it is not registered",
  );

  const thermostat = api.registered[0];
  assert.strictEqual(thermostat.type, "thermostat");
  assert.strictEqual(thermostat.name, "Living room");
  for (const capability of ["temperature", "humidity", "target_temp", "heating_state", "heating_mode", "online"]) {
    assert.ok(thermostat.capabilities.includes(capability), `thermostat should declare ${capability}`);
  }
  assert.ok(thermostat.capabilities.includes("schedule_resume"));
  assert.strictEqual(thermostat.state.temperature, 19.5);
  assert.strictEqual(thermostat.state.target_temp, 21);
  assert.strictEqual(thermostat.state.min_target_temp, 5);
  assert.strictEqual(thermostat.state.max_target_temp, 25);

  const rows = thermostat.metadata.ui.sections[0].rows;
  const powerRow = rows.find((row) => row.key === "heating_power");
  assert.ok(powerRow, "the heating power is a read-only row in the descriptor");
  assert.strictEqual(powerRow.type, "value");
  assert.strictEqual(powerRow.format, "percent");
  assert.ok(rows.some((row) => row.key === "target_temp" && row.type === "stepper"));
  assert.ok(rows.some((row) => row.key === "heating_mode" && row.type === "segment"));

  const waterHeater = api.registered[1];
  assert.strictEqual(waterHeater.type, "water_heater");
  assert.strictEqual(waterHeater.name, "Hot water");
  assert.ok(waterHeater.capabilities.includes("on"));
  assert.ok(waterHeater.capabilities.includes("target_temp"));
  assert.ok(!waterHeater.capabilities.includes("heating_mode"));
  assert.strictEqual(waterHeater.state.on, true);
  assert.strictEqual(waterHeater.state.target_temp, 55);
  assert.ok(!("temperature" in waterHeater.state), "a hot-water zone with no sensor publishes no temperature");
  const waterRows = waterHeater.metadata.ui.sections[0].rows;
  assert.deepStrictEqual(
    waterRows.map((row) => row.key),
    ["on", "target_temp", "schedule_resume"],
  );
});

test("each poll pushes the zone state to the hub", async () => {
  const transport = makeFakeTransport({ ...TWO_ZONES });
  const api = startWith(transport);

  await plugin.__pollOnce();
  assert.strictEqual(api.stateFor("tado-101-1").heating_mode, 1);
  assert.strictEqual(api.stateFor("tado-101-1").heating_state, 1);

  transport.states[101][1] = heatingState({ power: "OFF", target: null, heatingPower: 0, inside: 18.2 });
  await plugin.__pollOnce();

  const state = api.stateFor("tado-101-1");
  assert.strictEqual(state.temperature, 18.2);
  assert.strictEqual(state.heating_mode, 0);
  assert.strictEqual(state.heating_state, 0);
  assert.strictEqual(state.heating_power, 0);
  assert.strictEqual(api.devices("tado-101-1").length, 1, "a state change does not re-register the device");
});

test("an offline zone reports online false and a device is only registered once", async () => {
  const transport = makeFakeTransport({ ...TWO_ZONES });
  const api = startWith(transport);

  await plugin.__pollOnce();
  transport.states[101][1] = heatingState({ link: "OFFLINE" });
  await plugin.__pollOnce();

  assert.strictEqual(api.stateFor("tado-101-1").online, false);
  assert.strictEqual(api.devices("tado-101-1").length, 1);
});

test("a zone that starts reporting humidity is re-registered with the extra capability", async () => {
  const transport = makeFakeTransport({
    homes: [{ id: 101, name: "Home" }],
    zones: { 101: [{ id: 1, name: "Bathroom", type: "HEATING" }] },
    states: { 101: { 1: heatingState({ humidity: null }) } },
  });
  const api = startWith(transport);

  await plugin.__pollOnce();
  assert.ok(!api.devices("tado-101-1")[0].capabilities.includes("humidity"));

  transport.states[101][1] = heatingState({ humidity: 52 });
  await plugin.__pollOnce();

  const devices = api.devices("tado-101-1");
  assert.strictEqual(devices.length, 2, "the device is upserted with its new capabilities");
  assert.ok(devices[1].capabilities.includes("humidity"));
  assert.ok(devices[1].metadata.ui.sections[0].rows.some((row) => row.key === "humidity"));
});

test("multi-home accounts register every zone, with the home name to tell them apart", async () => {
  const transport = makeFakeTransport({
    homes: [
      { id: 101, name: "Home" },
      { id: 202, name: "Beach house" },
    ],
    zones: {
      101: [{ id: 1, name: "Kitchen", type: "HEATING" }],
      202: [{ id: 1, name: "Kitchen", type: "HEATING" }],
    },
    states: {
      101: { 1: heatingState() },
      202: { 1: heatingState({ power: "OFF", target: null, heatingPower: 0 }) },
    },
  });
  const api = startWith(transport);

  await plugin.__pollOnce();

  assert.deepStrictEqual(
    api.registered.map((device) => device.id),
    ["tado-101-1", "tado-202-1"],
  );
  assert.strictEqual(api.registered[0].name, "Kitchen — Home");
  assert.strictEqual(api.registered[1].name, "Kitchen — Beach house");
  assert.strictEqual(api.stateFor("tado-202-1").heating_mode, 0);
  assert.strictEqual(api.stateFor("tado-101-1").heating_mode, 1);
});

test("hide_hot_water leaves hot-water zones out", async () => {
  const transport = makeFakeTransport({ ...TWO_ZONES });
  const api = startWith(transport, { poll_seconds: 600, hide_hot_water: true });

  await plugin.__pollOnce();

  assert.deepStrictEqual(
    api.registered.map((device) => device.id),
    ["tado-101-1"],
  );
});

test("a failed poll marks the devices offline and logs a warning instead of crashing", async () => {
  const transport = makeFakeTransport({ ...TWO_ZONES });
  const api = startWith(transport);

  await plugin.__pollOnce();
  transport.fail = "ECONNRESET";

  await plugin.__pollOnce();

  assert.strictEqual(api.stateFor("tado-101-1").online, false);
  assert.strictEqual(api.stateFor("tado-101-2").online, false);
  assert.ok(api.logs.some((entry) => entry.level === "warn" && /ECONNRESET/.test(entry.message)));
});

test("zone limits fall back to the tado defaults when the capabilities call fails", async () => {
  const transport = makeFakeTransport({ ...TWO_ZONES, failOn: "capabilities" });
  transport.fail = "HTTP 500";
  const api = startWith(transport);

  await plugin.__pollOnce();

  assert.strictEqual(api.registered[0].state.min_target_temp, 5);
  assert.strictEqual(api.registered[0].state.max_target_temp, 25);
  assert.strictEqual(api.registered[1].state.min_target_temp, 30);
  assert.strictEqual(api.registered[1].state.max_target_temp, 65);
  assert.ok(api.logs.some((entry) => entry.level === "warn" && /limits/.test(entry.message)));
});

test("an account with no homes registers nothing and says so", async () => {
  const transport = makeFakeTransport({ homes: [], zones: {}, states: {} });
  const api = startWith(transport);

  await plugin.__pollOnce();

  assert.strictEqual(api.registered.length, 0);
  assert.ok(api.logs.some((entry) => entry.level === "warn" && /no homes/.test(entry.message)));
});

// ── Commands ─────────────────────────────────────────────────────────────────

test("a target temperature from the app becomes a MANUAL overlay and is confirmed at once", async () => {
  const transport = makeFakeTransport({ ...TWO_ZONES });
  const api = startWith(transport);
  await plugin.__pollOnce();

  await api.commandHandler("tado-101-1", "target_temp", 22.5);

  const call = transport.calls.find((entry) => entry[0] === "setZoneOverlay");
  assert.deepStrictEqual(call, [
    "setZoneOverlay",
    101,
    1,
    {
      setting: { type: "HEATING", power: "ON", temperature: { celsius: 22.5 } },
      termination: { type: "MANUAL", typeSkillBasedApp: "MANUAL" },
    },
  ]);
  assert.strictEqual(api.stateFor("tado-101-1").target_temp, 22.5);
  assert.strictEqual(api.stateFor("tado-101-1").heating_mode, 1);
});

test("switching a heating zone off sends power OFF with no temperature", async () => {
  const transport = makeFakeTransport({ ...TWO_ZONES });
  const api = startWith(transport);
  await plugin.__pollOnce();

  await api.commandHandler("tado-101-1", "heating_mode", 0);

  const [, , , payload] = transport.calls.find((entry) => entry[0] === "setZoneOverlay");
  assert.deepStrictEqual(payload.setting, { type: "HEATING", power: "OFF" });
  assert.strictEqual(api.stateFor("tado-101-1").heating_mode, 0);
  assert.strictEqual(api.stateFor("tado-101-1").heating_state, 0);
  assert.strictEqual(api.stateFor("tado-101-1").heating_power, 0);
});

test("switching a heating zone on, or with a plain on, keeps the target it had", async () => {
  const transport = makeFakeTransport({ ...TWO_ZONES });
  const api = startWith(transport);
  await plugin.__pollOnce();

  await api.commandHandler("tado-101-1", "heating_mode", 1);
  assert.deepStrictEqual(transport.calls.at(-1)[3].setting, {
    type: "HEATING",
    power: "ON",
    temperature: { celsius: 21 },
  });

  await api.commandHandler("tado-101-1", "on", true);
  assert.strictEqual(transport.calls.at(-1)[3].setting.power, "ON");
});

test("hot-water commands use the HOT_WATER setting type and the on key", async () => {
  const transport = makeFakeTransport({ ...TWO_ZONES });
  const api = startWith(transport);
  await plugin.__pollOnce();

  await api.commandHandler("tado-101-2", "target_temp", 60);
  assert.deepStrictEqual(transport.calls.find((entry) => entry[0] === "setZoneOverlay")[3].setting, {
    type: "HOT_WATER",
    power: "ON",
    temperature: { celsius: 60 },
  });
  assert.strictEqual(api.stateFor("tado-101-2").on, true);

  await api.commandHandler("tado-101-2", "on", false);
  const [, , , payload] = transport.calls.at(-1);
  assert.deepStrictEqual(payload.setting, { type: "HOT_WATER", power: "OFF" });
  assert.strictEqual(api.stateFor("tado-101-2").on, false);
});

test("resume schedule deletes the overlay instead of writing one", async () => {
  const transport = makeFakeTransport({ ...TWO_ZONES });
  const api = startWith(transport);
  await plugin.__pollOnce();

  await api.commandHandler("tado-101-1", "schedule_resume", true);

  assert.deepStrictEqual(transport.calls.at(-1), ["clearZoneOverlay", 101, 1]);
  assert.strictEqual(transport.calls.some((entry) => entry[0] === "setZoneOverlay"), false);
});

test("a command for an unknown device or an unhandled key sends nothing", async () => {
  const transport = makeFakeTransport({ ...TWO_ZONES });
  const api = startWith(transport);
  await plugin.__pollOnce();
  const before = transport.calls.length;

  await api.commandHandler("tado-999-9", "target_temp", 20);
  await api.commandHandler("tado-101-1", "brightness", 50);
  await api.commandHandler("tado-101-2", "heating_mode", 0);

  assert.strictEqual(transport.calls.length, before);
});

test("a rejected command is logged and nothing is confirmed to the hub", async () => {
  const transport = makeFakeTransport({ ...TWO_ZONES });
  const api = startWith(transport);
  await plugin.__pollOnce();
  const updatesBefore = api.updates.length;
  transport.fail = "HTTP 500";
  transport.failOn = "overlay";

  await api.commandHandler("tado-101-1", "target_temp", 22.5);

  assert.strictEqual(api.updates.length, updatesBefore, "no optimistic state for a command tado refused");
  assert.ok(api.logs.some((entry) => entry.level === "error" && /target_temp/.test(entry.message)));
});

// ── Setup actions ────────────────────────────────────────────────────────────

test("the setup actions answer before there is any config or sign-in", async () => {
  // A fresh install: the hub starts the plugin with an empty config and no
  // session, and the app still asks for the Test button and the sign-in status.
  const fresh = makeFakeApi({});
  plugin.__setTransport(() => makeFakeTransport({ ...TWO_ZONES }));
  plugin.start({}, fresh);

  assert.strictEqual(typeof fresh.actionHandler, "function");

  const status = await fresh.actionHandler("tado.status");
  assert.strictEqual(status.state, "waiting");

  const tested = await fresh.actionHandler("testConfig");
  assert.strictEqual(tested.ok, false);
  assert.match(tested.message, /Sign in with tado/);

  await assert.rejects(() => fresh.actionHandler("nope"), /unknown action/);
});

test("testConfig signs in with the stored session and counts the account's zones", async () => {
  storeSession();
  const transport = makeFakeTransport({ ...TWO_ZONES });
  const api = makeFakeApi({ poll_seconds: 600 });
  plugin.__setTransport(() => transport);
  plugin.start({ poll_seconds: 600 }, api);
  plugin.stop(); // testConfig must work with the plugin stopped

  const stopped = makeFakeApi({});
  plugin.start({ poll_seconds: 600 }, stopped);
  const result = await stopped.actionHandler("testConfig");

  assert.strictEqual(result.ok, true);
  assert.match(result.message, /user@example\.com/);
  assert.match(result.message, /2 zones in 1 home/);
});

test("testConfig resolves the vendor's own reason when the account cannot be read", async () => {
  storeSession();
  const transport = makeFakeTransport({ ...TWO_ZONES });
  transport.failError = authError("invalid_grant", "tado no longer accepts the stored sign-in (invalid_grant)");
  const api = makeFakeApi({});
  plugin.__setTransport(() => transport);
  plugin.start({ poll_seconds: 600 }, api);

  const result = await api.actionHandler("testConfig");

  assert.strictEqual(result.ok, false);
  assert.match(result.message, /no longer accepts the stored sign-in/);
});

test("the Refresh action reads the account once instead of waiting for the next poll", async () => {
  const transport = makeFakeTransport({ ...TWO_ZONES });
  const api = startWith(transport, { poll_seconds: 600 });

  const result = await api.actionHandler("tado.refresh", { deviceId: "tado-101-1" });

  assert.strictEqual(result.ok, true);
  assert.match(result.message, /2 zones/);
  assert.ok(transport.calls.some((entry) => entry[0] === "getZoneStates" && entry[1] === 101));
  assert.strictEqual(api.registered.length, 2);
});

test("the Refresh action says to sign in when there is no session", async () => {
  const api = makeFakeApi({});
  plugin.__setTransport(() => makeFakeTransport({ ...TWO_ZONES }));
  plugin.start({}, api);

  const result = await api.actionHandler("tado.refresh", {});

  assert.strictEqual(result.ok, false);
  assert.match(result.message, /Sign in with tado/);
});

// ── The sign-in flow ─────────────────────────────────────────────────────────

function signInHttp({ tokenStatus = "pending", email = "user@example.com" } = {}) {
  let tokenCalls = 0;
  return makeFakeHttp((request) => {
    if (request.url === `${AUTH_BASE}/device_authorize`) {
      return {
        status: 200,
        body: {
          device_code: "device-code-1",
          user_code: "ABCD-EFGH",
          verification_uri: "https://login.tado.com/oauth2/device",
          verification_uri_complete: "https://login.tado.com/oauth2/device?user_code=ABCD-EFGH",
          interval: 5,
          expires_in: 300,
        },
      };
    }
    if (request.url === `${AUTH_BASE}/token`) {
      tokenCalls += 1;
      const body = formOf(request.body);
      assert.strictEqual(body.device_code, "device-code-1");
      if (tokenStatus === "denied") {
        return { status: 400, body: { error: "access_denied", error_description: "The user denied the request" } };
      }
      if (tokenStatus === "pending" && tokenCalls === 1) {
        return { status: 400, body: { error: "authorization_pending" } };
      }
      return {
        status: 200,
        body: { access_token: "access-signin", refresh_token: "refresh-signin", expires_in: 599, token_type: "bearer" },
      };
    }
    throw new Error(`unexpected request ${request.url}`);
  });
}

test("Sign in with tado: the user confirms the code, the session is stored and the zones appear", async () => {
  const transport = makeFakeTransport({ ...TWO_ZONES });
  transport.email = "user@example.com";
  const http = signInHttp();
  const api = makeFakeApi({ poll_seconds: 600 });
  plugin.__setHttp(http);
  plugin.__setTransport(() => transport);
  plugin.start({ poll_seconds: 600 }, api);

  const login = await api.actionHandler("tado.login", { email: "user@example.com" });
  assert.strictEqual(login.ok, true);
  assert.match(login.message, /https:\/\/login\.tado\.com\/oauth2\/device\?user_code=ABCD-EFGH/);
  assert.match(login.message, /check the code ABCD-EFGH/);

  const waiting = await api.actionHandler("tado.status");
  assert.strictEqual(waiting.state, "waiting");
  assert.strictEqual(waiting.qr, "https://login.tado.com/oauth2/device?user_code=ABCD-EFGH");
  assert.strictEqual(session.load(), null, "nothing is stored until tado confirms");

  await plugin.__pollSignIn(); // authorization_pending
  assert.strictEqual((await api.actionHandler("tado.status")).state, "waiting");

  await plugin.__pollSignIn(); // the token arrives
  const stored = session.load();
  assert.strictEqual(stored.refresh_token, "refresh-signin");
  assert.strictEqual(stored.access_token, "access-signin");
  assert.strictEqual(fs.statSync(session.sessionFilePath()).mode & 0o777, 0o600);

  const linked = await api.actionHandler("tado.status");
  assert.strictEqual(linked.state, "linked");

  // The plugin restarts itself with the new session and discovers the zones.
  await new Promise((resolve) => setTimeout(resolve, 700));
  await plugin.__pollOnce();

  assert.ok(api.devices("tado-101-1").length >= 1);
  assert.ok(api.devices("tado-101-2").length >= 1);
  const status = await api.actionHandler("tado.status");
  assert.strictEqual(status.state, "linked");
  assert.strictEqual(status.deviceCount, 2);
});

test("a sign-in that tado refuses becomes an error state, not a stored session", async () => {
  const transport = makeFakeTransport({ ...TWO_ZONES });
  const api = makeFakeApi({ poll_seconds: 600 });
  plugin.__setHttp(signInHttp({ tokenStatus: "denied" }));
  plugin.__setTransport(() => transport);
  plugin.start({ poll_seconds: 600 }, api);

  await api.actionHandler("tado.login", {});
  await plugin.__pollSignIn();

  const status = await api.actionHandler("tado.status");
  assert.strictEqual(status.state, "error");
  assert.match(status.error, /denied/);
  assert.strictEqual(session.load(), null);
});

test("a sign-in for a different tado account is refused instead of linked", async () => {
  const transport = makeFakeTransport({ ...TWO_ZONES });
  transport.meOverride = { email: "someone-else@example.com", homes: [{ id: 101, name: "Home" }] };
  const api = makeFakeApi({ poll_seconds: 600 });
  plugin.__setHttp(signInHttp());
  plugin.__setTransport(() => transport);
  plugin.start({ poll_seconds: 600 }, api);

  await api.actionHandler("tado.login", { email: "user@example.com" });
  await plugin.__pollSignIn(); // authorization_pending
  await plugin.__pollSignIn(); // token arrives, identity check fails

  const status = await api.actionHandler("tado.status");
  assert.strictEqual(status.state, "error");
  assert.match(status.error, /different account/);
  assert.strictEqual(session.load(), null);
});

test("a second Sign in tap reuses the pending code instead of asking tado again", async () => {
  const http = signInHttp();
  const api = makeFakeApi({ poll_seconds: 600 });
  plugin.__setHttp(http);
  plugin.__setTransport(() => makeFakeTransport({ ...TWO_ZONES }));
  plugin.start({ poll_seconds: 600 }, api);

  const first = await api.actionHandler("tado.login", { email: "user@example.com" });
  const second = await api.actionHandler("tado.login", { email: "user@example.com" });

  assert.strictEqual(first.ok, true);
  assert.strictEqual(second.message, first.message);
  assert.strictEqual(
    http.requests.filter((request) => request.url === `${AUTH_BASE}/device_authorize`).length,
    1,
  );
});

test("a sign-in that cannot even start explains why", async () => {
  const api = makeFakeApi({});
  plugin.__setHttp(makeFakeHttp(() => ({ status: 500, body: null })));
  plugin.start({}, api);

  const result = await api.actionHandler("tado.login", {});

  assert.strictEqual(result.ok, false);
  assert.match(result.message, /tado sign-in could not start/);
});

// ── Lifecycle ────────────────────────────────────────────────────────────────

test("the plugin does not poll before it is signed in, and says what to do", () => {
  const transport = makeFakeTransport({ ...TWO_ZONES });
  const api = makeFakeApi({});
  plugin.__setTransport(() => transport);
  plugin.start({ poll_seconds: 600 }, api);

  assert.strictEqual(transport.calls.length, 0);
  assert.ok(api.logs.some((entry) => entry.level === "warn" && /Sign in with tado/.test(entry.message)));
});

test("an expired sign-in stops the polling and raises one warning", async () => {
  storeSession();
  const transport = makeFakeTransport({ ...TWO_ZONES });
  const api = startWith(transport);
  await plugin.__pollOnce();
  assert.ok(api.devices("tado-101-1").length >= 1);

  transport.failError = authError("invalid_grant", "tado no longer accepts the stored sign-in (invalid_grant)");
  await plugin.__pollOnce();

  assert.strictEqual(api.warnings.length, 1);
  assert.strictEqual(api.warnings[0].code, "tado_sign_in_expired");

  transport.failError = null;
  const callsBefore = transport.calls.length;
  await plugin.__pollOnce();
  assert.strictEqual(transport.calls.length, callsBefore, "a broken sign-in is not polled in a loop");
});

test("setConfig tears the old instance down and rebuilds it from the new config", async () => {
  storeSession();
  const transport = makeFakeTransport({ ...TWO_ZONES });
  const api = startWith(transport);
  await plugin.__pollOnce();
  assert.strictEqual(api.registered.length, 2);

  plugin.setConfig({ poll_seconds: 600, hide_hot_water: true });
  await plugin.__pollOnce();

  const last = api.registered.at(-1);
  assert.strictEqual(last.id, "tado-101-1");
  assert.strictEqual(api.devices("tado-101-2").length, 1, "the hot-water zone is not re-registered");
  assert.ok(transport.calls.filter((entry) => entry[0] === "getMe").length >= 2, "the new instance discovers again");
});

test("stop is safe before start and twice, and disposes both handlers", async () => {
  assert.doesNotThrow(() => plugin.stop());
  assert.doesNotThrow(() => plugin.stop());

  storeSession();
  const transport = makeFakeTransport({ ...TWO_ZONES });
  const api = startWith(transport);
  await plugin.__pollOnce();

  plugin.stop();
  plugin.stop();

  assert.strictEqual(api.commandHandler, null);
  assert.strictEqual(api.actionHandler, null);
  assert.strictEqual(api.disposed, 2);

  const updatesBefore = api.updates.length;
  await plugin.__pollOnce();
  assert.strictEqual(api.updates.length, updatesBefore, "nothing polls after stop");
});
