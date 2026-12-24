"use strict";

// Pure mapping tests: tado zone states in, Doimus state keys and overlay
// payloads out. No HTTP, no timers.

const { test } = require("node:test");
const assert = require("node:assert");

const mapping = require("../mapping");
const { heatingState, hotWaterState, HEATING_CAPABILITIES, HOT_WATER_CAPABILITIES } = require("./helpers");

test("heating zone state maps to the thermostat state keys", () => {
  const state = mapping.zoneStateToState(heatingState({ power: "ON", target: 21, inside: 19.5, humidity: 47.5, heatingPower: 40 }), "HEATING", {
    min: 5,
    max: 25,
    step: 0.5,
  });

  assert.strictEqual(state.temperature, 19.5);
  assert.strictEqual(state.humidity, 47.5);
  assert.strictEqual(state.target_temp, 21);
  assert.strictEqual(state.heating_mode, 1);
  assert.strictEqual(state.heating_state, 1);
  assert.strictEqual(state.heating_power, 40);
  assert.strictEqual(state.online, true);
  assert.strictEqual(state.min_target_temp, 5);
  assert.strictEqual(state.max_target_temp, 25);
});

test("a heating zone that is switched off is not heating, whatever its power was", () => {
  const state = mapping.zoneStateToState(
    heatingState({ power: "OFF", target: null, heatingPower: 65 }),
    "HEATING",
    { min: 5, max: 25, step: 0.5 },
  );

  assert.strictEqual(state.heating_mode, 0);
  assert.strictEqual(state.heating_state, 0);
  assert.strictEqual(state.heating_power, 65); // the physical reading is still reported
  assert.ok(!("target_temp" in state), "no target is published while tado reports none");
});

test("heating_state follows heatingPower, and is 0 when the zone has no power reading", () => {
  const idle = mapping.zoneStateToState(heatingState({ heatingPower: 0 }), "HEATING", mapping.boundsFor("HEATING", null));
  assert.strictEqual(idle.heating_state, 0);

  const noReading = mapping.zoneStateToState(heatingState({ heatingPower: null }), "HEATING", mapping.boundsFor("HEATING", null));
  assert.strictEqual(noReading.heating_state, 0);
  assert.ok(!("heating_power" in noReading));
});

test("a zone whose link state is OFFLINE maps to online false", () => {
  const state = mapping.zoneStateToState(heatingState({ link: "OFFLINE" }), "HEATING", mapping.boundsFor("HEATING", null));
  assert.strictEqual(state.online, false);
});

test("a hot-water zone maps to on/off and its setpoint, with no heating mode", () => {
  const state = mapping.zoneStateToState(hotWaterState({ power: "ON", target: 55 }), "HOT_WATER", mapping.boundsFor("HOT_WATER", null));

  assert.strictEqual(state.on, true);
  assert.strictEqual(state.target_temp, 55);
  assert.strictEqual(state.heating_state, 1, "a hot-water zone with no power reading reports heating while it is on");
  assert.ok(!("heating_mode" in state));
  assert.ok(!("temperature" in state), "tado publishes no water temperature for most hot-water zones");
  assert.ok(!("humidity" in state));
});

test("a hot-water zone switched off reports on false and not heating", () => {
  const state = mapping.zoneStateToState(hotWaterState({ power: "OFF", target: null }), "HOT_WATER", mapping.boundsFor("HOT_WATER", null));
  assert.strictEqual(state.on, false);
  assert.strictEqual(state.heating_state, 0);
  assert.ok(!("target_temp" in state));
});

test("an overlay setting is read when the zone state carries no setting of its own", () => {
  const zoneState = heatingState({ power: "ON", target: 21 });
  zoneState.overlay = { setting: { type: "HEATING", power: "ON", temperature: { celsius: 23.5 } } };
  zoneState.setting = null;

  assert.strictEqual(mapping.targetTemperature(zoneState), 23.5);
  assert.strictEqual(mapping.isOn(zoneState), true);
});

test("bounds come from the zone capabilities, falling back to tado's ranges", () => {
  assert.deepStrictEqual(mapping.boundsFor("HEATING", HEATING_CAPABILITIES), { min: 5, max: 25, step: 0.5 });
  assert.deepStrictEqual(mapping.boundsFor("HOT_WATER", HOT_WATER_CAPABILITIES), { min: 30, max: 65, step: 0.5 });
  assert.deepStrictEqual(mapping.boundsFor("HEATING", null), { min: 5, max: 25, step: 0.5 });
  assert.deepStrictEqual(mapping.boundsFor("HOT_WATER", null), { min: 30, max: 65, step: 0.5 });
  // A capabilities reply with an impossible range falls back to the defaults.
  assert.deepStrictEqual(mapping.boundsFor("HEATING", { temperatures: { celsius: { min: 20, max: 10 } } }), {
    min: 20,
    max: 25,
    step: 0.5,
  });
  // A half-degree or coarser step is kept; tado's 0.1 is widened for the stepper.
  assert.strictEqual(mapping.boundsFor("HEATING", { temperatures: { celsius: { min: 5, max: 25, step: 0.5 } } }).step, 0.5);
  assert.strictEqual(mapping.boundsFor("HEATING", { temperatures: { celsius: { min: 5, max: 25, step: 1 } } }).step, 1);
});

test("flags describe which optional readings a zone reports", () => {
  assert.deepStrictEqual(mapping.flagsFor(heatingState()), { temperature: true, humidity: true, heatingPower: true });
  assert.deepStrictEqual(mapping.flagsFor(heatingState({ humidity: null, heatingPower: null })), {
    temperature: true,
    humidity: false,
    heatingPower: false,
  });
  assert.deepStrictEqual(mapping.flagsFor(hotWaterState()), {
    temperature: false,
    humidity: false,
    heatingPower: false,
  });
});

test("capabilities only offer what the zone can fill, and every writable row is declared", () => {
  assert.deepStrictEqual(mapping.capabilitiesFor("HEATING", { temperature: true, humidity: true, heatingPower: true }), [
    "temperature",
    "humidity",
    "target_temp",
    "heating_state",
    "heating_mode",
    "online",
    "schedule_resume",
    "heating_power",
  ]);
  assert.deepStrictEqual(mapping.capabilitiesFor("HOT_WATER", { temperature: false, humidity: false, heatingPower: false }), [
    "on",
    "target_temp",
    "heating_state",
    "online",
    "schedule_resume",
  ]);
});

test("the heating descriptor carries the controls and the heating-power readout", () => {
  const descriptor = mapping.descriptorFor("HEATING", { temperature: true, humidity: true, heatingPower: true }, {
    min: 5,
    max: 25,
    step: 0.5,
  });
  const rows = descriptor.sections[0].rows;
  const byKey = Object.fromEntries(rows.map((row) => [row.key, row]));

  assert.strictEqual(byKey.temperature.format, "celsius");
  assert.strictEqual(byKey.humidity.format, "percent");
  assert.strictEqual(byKey.heating_power.type, "value");
  assert.strictEqual(byKey.heating_power.format, "percent");
  assert.strictEqual(byKey.target_temp.type, "stepper");
  assert.strictEqual(byKey.target_temp.min_key, "min_target_temp");
  assert.strictEqual(byKey.target_temp.max_key, "max_target_temp");
  assert.strictEqual(byKey.target_temp.step, 0.5);
  assert.strictEqual(byKey.heating_mode.type, "segment");
  assert.deepStrictEqual(
    byKey.heating_mode.options.map((option) => option.value),
    [0, 1],
  );
  assert.strictEqual(byKey.schedule_resume.type, "button");
});

test("a hot-water descriptor offers the on/off toggle and no heating mode", () => {
  const descriptor = mapping.descriptorFor("HOT_WATER", { temperature: false, humidity: false, heatingPower: false }, {
    min: 30,
    max: 65,
    step: 0.5,
  });
  const keys = descriptor.sections[0].rows.map((row) => row.key);
  assert.deepStrictEqual(keys, ["on", "target_temp", "schedule_resume"]);
  assert.strictEqual(descriptor.sections[0].title, "Hot water");
});

test("a target temperature command becomes a MANUAL overlay, clamped to the zone limits", () => {
  const plan = mapping.commandFor({
    zoneType: "HEATING",
    key: "target_temp",
    value: 40,
    bounds: { min: 5, max: 25, step: 0.5 },
    current: { target_temp: 21, heating_mode: 0 },
    flags: { heatingPower: true },
  });

  assert.strictEqual(plan.action, "overlay");
  assert.deepStrictEqual(plan.payload, {
    setting: { type: "HEATING", power: "ON", temperature: { celsius: 25 } },
    termination: { type: "MANUAL", typeSkillBasedApp: "MANUAL" },
  });
  assert.deepStrictEqual(plan.optimistic, { target_temp: 25, heating_mode: 1 });
});

test("a target temperature is rounded to two decimals and switches the zone on", () => {
  const plan = mapping.commandFor({
    zoneType: "HOT_WATER",
    key: "target_temp",
    value: 52.456,
    bounds: { min: 30, max: 65, step: 0.5 },
    current: { target_temp: 55, on: false },
    flags: {},
  });

  assert.deepStrictEqual(plan.payload.setting, { type: "HOT_WATER", power: "ON", temperature: { celsius: 52.46 } });
  assert.deepStrictEqual(plan.optimistic, { target_temp: 52.46, on: true });
});

test("switching a heating zone off sends power OFF with no temperature", () => {
  const plan = mapping.commandFor({
    zoneType: "HEATING",
    key: "heating_mode",
    value: 0,
    bounds: { min: 5, max: 25, step: 0.5 },
    current: { target_temp: 21, heating_mode: 1 },
    flags: { heatingPower: true },
  });

  assert.deepStrictEqual(plan.payload, {
    setting: { type: "HEATING", power: "OFF" },
    termination: { type: "MANUAL", typeSkillBasedApp: "MANUAL" },
  });
  assert.deepStrictEqual(plan.optimistic, { heating_mode: 0, heating_state: 0, heating_power: 0 });
});

test("switching a heating zone on keeps its target temperature", () => {
  const plan = mapping.commandFor({
    zoneType: "HEATING",
    key: "heating_mode",
    value: 1,
    bounds: { min: 5, max: 25, step: 0.5 },
    current: { target_temp: 19.5 },
    flags: {},
  });

  assert.deepStrictEqual(plan.payload.setting, { type: "HEATING", power: "ON", temperature: { celsius: 19.5 } });
  assert.deepStrictEqual(plan.optimistic, { heating_mode: 1 });
});

test("a hot-water zone is switched on and off through `on`", () => {
  const off = mapping.commandFor({
    zoneType: "HOT_WATER",
    key: "on",
    value: false,
    bounds: { min: 30, max: 65, step: 0.5 },
    current: { target_temp: 55, on: true },
    flags: {},
  });
  assert.deepStrictEqual(off.payload.setting, { type: "HOT_WATER", power: "OFF" });
  assert.deepStrictEqual(off.optimistic, { on: false, heating_state: 0 });

  const on = mapping.commandFor({
    zoneType: "HOT_WATER",
    key: "on",
    value: true,
    bounds: { min: 30, max: 65, step: 0.5 },
    current: { target_temp: 55, on: false },
    flags: {},
  });
  assert.deepStrictEqual(on.payload.setting, { type: "HOT_WATER", power: "ON", temperature: { celsius: 55 } });
  assert.deepStrictEqual(on.optimistic, { on: true });
});

test("resume schedule is a plain overlay delete", () => {
  const plan = mapping.commandFor({
    zoneType: "HEATING",
    key: "schedule_resume",
    value: true,
    bounds: { min: 5, max: 25, step: 0.5 },
    current: { target_temp: 21 },
    flags: {},
  });
  assert.deepStrictEqual(plan, { action: "resume", optimistic: {} });
});

test("keys a zone does not handle are ignored, and an unparseable value is not sent", () => {
  const unknown = mapping.commandFor({
    zoneType: "HEATING",
    key: "brightness",
    value: 50,
    bounds: { min: 5, max: 25, step: 0.5 },
    current: {},
    flags: {},
  });
  assert.strictEqual(unknown, null);

  const badTemp = mapping.commandFor({
    zoneType: "HEATING",
    key: "target_temp",
    value: "warm",
    bounds: { min: 5, max: 25, step: 0.5 },
    current: {},
    flags: {},
  });
  assert.strictEqual(badTemp, null);

  const badMode = mapping.commandFor({
    zoneType: "HEATING",
    key: "heating_mode",
    value: { nonsense: true },
    bounds: { min: 5, max: 25, step: 0.5 },
    current: {},
    flags: {},
  });
  assert.strictEqual(badMode, null);
});

test("device ids are stable and names carry the home only on multi-home accounts", () => {
  assert.strictEqual(mapping.deviceId(101, 2), "tado-101-2");
  assert.strictEqual(mapping.deviceId(101, 2), mapping.deviceId(101, 2));

  assert.strictEqual(mapping.deviceName({ id: 1, name: "Home" }, { id: 2, name: "Kitchen" }, 1), "Kitchen");
  assert.strictEqual(mapping.deviceName({ id: 1, name: "Home" }, { id: 2, name: "Kitchen" }, 2), "Kitchen — Home");
  assert.strictEqual(mapping.deviceName({ id: 1, name: "Home" }, { id: 2, name: "" }, 1), "Zone 2");
});

test("the registration payload declares the device type, capabilities and descriptor together", () => {
  const entry = { deviceId: "tado-101-1", name: "Living room", zoneId: 1, homeId: 101, zoneType: "HEATING" };
  const flags = { temperature: true, humidity: false, heatingPower: true };
  const bounds = { min: 5, max: 25, step: 0.5 };
  const registration = mapping.registration(entry, flags, bounds, { temperature: 19.5, target_temp: 21 });

  assert.strictEqual(registration.id, "tado-101-1");
  assert.strictEqual(registration.type, "thermostat");
  assert.deepStrictEqual(registration.capabilities, mapping.capabilitiesFor("HEATING", flags));
  assert.deepStrictEqual(registration.state, { temperature: 19.5, target_temp: 21 });
  assert.strictEqual(registration.metadata.icon, "thermostat");
  assert.strictEqual(registration.metadata.zone_id, 1);
  assert.ok(registration.metadata.ui.sections[0].rows.length >= 4);

  assert.strictEqual(mapping.deviceTypeFor("HOT_WATER"), "water_heater");
  assert.strictEqual(mapping.zoneTypeOf({ type: "AIR_CONDITIONING" }), null);
});
