"use strict";

// Mapping between tado's cloud model and the Doimus device contract.
//
// Everything here is pure: a tado zone state goes in, Doimus state keys and
// overlay payloads come out. No HTTP, no timers, no hub — the lifecycle lives
// in index.js. The field names follow tado's v2 API: a zone state carries
// `setting` (type, power, temperature), `overlay`/`overlayType`,
// `sensorDataPoints.insideTemperature.celsius`,
// `sensorDataPoints.humidity.percentage`,
// `activityDataPoints.heatingPower.percentage` and `link.state`.

const ZONE_HEATING = "HEATING";
const ZONE_HOT_WATER = "HOT_WATER";
const SUPPORTED_ZONE_TYPES = [ZONE_HEATING, ZONE_HOT_WATER];

const POWER_KEY = "heating_power";

// tado's own ranges, used when a zone's capabilities endpoint does not answer:
// heating 5–25 °C, hot water 30–65 °C (the steps tado's app offers).
const DEFAULT_BOUNDS = {
  [ZONE_HEATING]: { min: 5, max: 25, step: 0.5 },
  [ZONE_HOT_WATER]: { min: 30, max: 65, step: 0.5 },
};

function round2(value) {
  return Math.round(value * 100) / 100;
}

function number(value) {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function zoneTypeOf(zone) {
  const type = String((zone && zone.type) || "").toUpperCase();
  return SUPPORTED_ZONE_TYPES.includes(type) ? type : null;
}

// ── Identity ─────────────────────────────────────────────────────────────────

// Stable across restarts: a tado zone id only changes if the zone is deleted
// and recreated, which is a new device by any measure.
function deviceId(homeId, zoneId) {
  return `tado-${homeId}-${zoneId}`;
}

function deviceName(home, zone, homeCount) {
  const zoneName = String((zone && zone.name) || "").trim() || `Zone ${zone && zone.id}`;
  const homeName = String((home && home.name) || "").trim();
  if (homeCount > 1 && homeName) return `${zoneName} — ${homeName}`;
  return zoneName;
}

function deviceTypeFor(zoneType) {
  return zoneType === ZONE_HOT_WATER ? "water_heater" : "thermostat";
}

// ── Limits ───────────────────────────────────────────────────────────────────

function boundsFor(zoneType, capabilities) {
  const fallback = DEFAULT_BOUNDS[zoneType] || DEFAULT_BOUNDS[ZONE_HEATING];
  const celsius = capabilities && capabilities.temperatures && capabilities.temperatures.celsius;
  const min = number(celsius && celsius.min);
  const max = number(celsius && celsius.max);
  const step = number(celsius && celsius.step);
  const resolvedMin = min === null ? fallback.min : min;
  const resolvedMax = max === null || max <= resolvedMin ? fallback.max : max;
  return {
    min: resolvedMin,
    max: resolvedMax,
    // tado valves set 0.1 °C, which is unusable with +/- buttons: a half degree
    // is the smallest step that works on the app's stepper.
    step: step !== null && step >= 0.5 ? step : fallback.step,
  };
}

// ── Reading a zone state ─────────────────────────────────────────────────────

function settingOf(zoneState) {
  if (zoneState && zoneState.setting) return zoneState.setting;
  if (zoneState && zoneState.overlay && zoneState.overlay.setting) return zoneState.overlay.setting;
  return {};
}

function zoneTemperature(zoneState) {
  const points = zoneState && zoneState.sensorDataPoints;
  return points && points.insideTemperature ? number(points.insideTemperature.celsius) : null;
}

function zoneHumidity(zoneState) {
  const points = zoneState && zoneState.sensorDataPoints;
  return points && points.humidity ? number(points.humidity.percentage) : null;
}

function heatingPower(zoneState) {
  const points = zoneState && zoneState.activityDataPoints;
  return points && points.heatingPower ? number(points.heatingPower.percentage) : null;
}

function targetTemperature(zoneState) {
  const setting = settingOf(zoneState);
  const fromSetting = setting.temperature ? number(setting.temperature.celsius) : null;
  if (fromSetting !== null) return fromSetting;
  const overlay = zoneState && zoneState.overlay && zoneState.overlay.setting;
  const fromOverlay = overlay && overlay.temperature ? number(overlay.temperature.celsius) : null;
  return fromOverlay;
}

function isOn(zoneState) {
  return String(settingOf(zoneState).power || "").toUpperCase() === "ON";
}

// tado reports the radiator's own connection in `link.state`. A state without a
// link block arrived from the cloud, so the zone answered: treat it as online.
function isOnline(zoneState) {
  if (!zoneState) return false;
  const link = zoneState.link;
  if (!link || !link.state) return true;
  return String(link.state).toUpperCase() === "ONLINE";
}

// Which optional fields this zone reports — drives both the capabilities and
// the UI descriptor, so a device is only offered a row it can fill.
function flagsFor(zoneState) {
  return {
    temperature: zoneTemperature(zoneState) !== null,
    humidity: zoneHumidity(zoneState) !== null,
    heatingPower: heatingPower(zoneState) !== null,
  };
}

function zoneStateToState(zoneState, zoneType, bounds) {
  const limits = bounds || boundsFor(zoneType, null);
  const state = {
    online: isOnline(zoneState),
    min_target_temp: limits.min,
    max_target_temp: limits.max,
  };
  if (!zoneState) return state;

  const temperature = zoneTemperature(zoneState);
  if (temperature !== null) state.temperature = temperature;
  const humidity = zoneHumidity(zoneState);
  if (humidity !== null) state.humidity = humidity;
  const target = targetTemperature(zoneState);
  if (target !== null) state.target_temp = target;
  const power = heatingPower(zoneState);
  if (power !== null) state[POWER_KEY] = power;
  const on = isOn(zoneState);

  if (zoneType === ZONE_HOT_WATER) {
    state.on = on;
    // A hot-water zone publishes no heating power of its own, so "heating" is
    // the zone's own power flag in that case.
    state.heating_state = power !== null ? (power > 0 ? 1 : 0) : on ? 1 : 0;
  } else {
    state.heating_mode = on ? 1 : 0;
    state.heating_state = on && power !== null && power > 0 ? 1 : 0;
  }
  return state;
}

// ── Capabilities and the UI descriptor ───────────────────────────────────────

function capabilitiesFor(zoneType, flags = {}) {
  const caps = [];
  if (flags.temperature) caps.push("temperature");
  if (flags.humidity) caps.push("humidity");
  if (zoneType === ZONE_HOT_WATER) {
    caps.push("on", "target_temp", "heating_state", "online", "schedule_resume");
  } else {
    caps.push("target_temp", "heating_state", "heating_mode", "online", "schedule_resume");
  }
  if (flags.heatingPower) caps.push(POWER_KEY);
  return caps;
}

// The descriptor is authoritative: when it is present the app renders these
// rows instead of the built-in thermostat hero, so it carries the controls too
// (target stepper, heating mode) and not only the readouts.
function descriptorFor(zoneType, flags = {}, bounds) {
  const limits = bounds || boundsFor(zoneType, null);
  const hotWater = zoneType === ZONE_HOT_WATER;
  const rows = [];
  if (flags.temperature) {
    rows.push({
      type: "value",
      key: "temperature",
      label: hotWater ? "Water temperature" : "Room temperature",
      format: "celsius",
    });
  }
  if (flags.humidity) {
    rows.push({ type: "value", key: "humidity", label: "Humidity", format: "percent" });
  }
  if (hotWater) {
    rows.push({ type: "toggle", key: "on", label: "Hot water" });
  }
  rows.push({
    type: "stepper",
    key: "target_temp",
    label: "Target temperature",
    min_key: "min_target_temp",
    max_key: "max_target_temp",
    step: limits.step,
    unit: "celsius",
  });
  if (!hotWater) {
    rows.push({
      type: "segment",
      key: "heating_mode",
      label: "Heating",
      options: [
        { value: 0, label: "Off" },
        { value: 1, label: "Heat" },
      ],
    });
  }
  if (flags.heatingPower) {
    rows.push({ type: "value", key: POWER_KEY, label: "Heating power", format: "percent" });
  }
  rows.push({ type: "button", key: "schedule_resume", label: "Resume tado schedule" });
  return { sections: [{ title: hotWater ? "Hot water" : "Heating", rows }] };
}

// The full `api.registerDevice` payload for one zone.
function registration(entry, flags, bounds, state) {
  return {
    id: entry.deviceId,
    name: entry.name,
    type: deviceTypeFor(entry.zoneType),
    capabilities: capabilitiesFor(entry.zoneType, flags),
    state,
    metadata: {
      icon: "thermostat",
      ui: descriptorFor(entry.zoneType, flags, bounds),
      // Identity for the app, not state: tado ids are small integers.
      zone_id: entry.zoneId,
      zone_type: entry.zoneType,
      home_id: entry.homeId,
    },
  };
}

// ── Writing: a Doimus command → an overlay ───────────────────────────────────

// tado's overlay payload for a heating / hot-water zone. MANUAL termination
// keeps the change until it is changed again (the tado app's own behaviour);
// TIMER and NEXT_TIME_BLOCK exist too, but a manual set should not silently
// expire. `termination` carries the pair tado itself returns in a zone state —
// `type` and `typeSkillBasedApp` — so either reading of the API is satisfied.
function overlayPayload({ zoneType, power, temperature }) {
  const setting = { type: zoneType, power: power ? "ON" : "OFF" };
  const celsius = number(temperature);
  if (power && celsius !== null) setting.temperature = { celsius: round2(celsius) };
  return {
    setting,
    termination: { type: "MANUAL", typeSkillBasedApp: "MANUAL" },
  };
}

function truthyOn(value) {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    const text = value.trim().toLowerCase();
    if (["on", "true", "1", "heat"].includes(text)) return true;
    if (["off", "false", "0", "cool"].includes(text)) return false;
  }
  return null;
}

function powerCommand(zoneType, on, knownTarget, flags) {
  const hotWater = zoneType === ZONE_HOT_WATER;
  const optimistic = hotWater ? { on } : { heating_mode: on ? 1 : 0 };
  if (!on) {
    optimistic.heating_state = 0;
    if (flags && flags.heatingPower) optimistic[POWER_KEY] = 0;
  }
  return {
    action: "overlay",
    payload: overlayPayload({
      zoneType,
      power: on,
      // Turning a zone on uses the target it already had; turning it off sends
      // no temperature at all.
      temperature: on ? knownTarget : undefined,
    }),
    optimistic,
  };
}

// Translate one app command into the tado request to send. Returns null for a
// key this zone does not handle, so the caller can ignore it silently.
//
// `target_temp` switches the zone on as well: that is what the tado app and the
// HomeKit/Home Assistant integrations do when a setpoint is given to a zone
// that was off, and a setpoint on an off zone would otherwise do nothing.
function commandFor({ zoneType, key, value, bounds, current, flags }) {
  const type = zoneType === ZONE_HOT_WATER ? ZONE_HOT_WATER : ZONE_HEATING;
  const state = current || {};
  const limits = bounds || boundsFor(type, null);
  const knownTarget = number(state.target_temp);
  const hotWater = type === ZONE_HOT_WATER;

  if (key === "schedule_resume") return { action: "resume", optimistic: {} };

  if (key === "target_temp") {
    const requested = typeof value === "number" ? value : Number(value);
    if (!Number.isFinite(requested)) return null;
    const target = round2(clamp(requested, limits.min, limits.max));
    const optimistic = { target_temp: target };
    if (hotWater) optimistic.on = true;
    else optimistic.heating_mode = 1;
    return {
      action: "overlay",
      payload: overlayPayload({ zoneType: type, power: true, temperature: target }),
      optimistic,
    };
  }

  // `on` is accepted on a heating zone too (a plain switch command from an
  // automation); a hot-water zone has no heating_mode.
  const accepted = hotWater ? ["on"] : ["heating_mode", "on"];
  if (!accepted.includes(key)) return null;
  const wantOn = truthyOn(value);
  if (wantOn === null) return null;
  return powerCommand(type, wantOn, knownTarget, flags);
}

module.exports = {
  ZONE_HEATING,
  ZONE_HOT_WATER,
  SUPPORTED_ZONE_TYPES,
  POWER_KEY,
  DEFAULT_BOUNDS,
  round2,
  clamp,
  zoneTypeOf,
  deviceId,
  deviceName,
  deviceTypeFor,
  boundsFor,
  settingOf,
  zoneTemperature,
  zoneHumidity,
  heatingPower,
  targetTemperature,
  isOn,
  isOnline,
  flagsFor,
  zoneStateToState,
  capabilitiesFor,
  descriptorFor,
  registration,
  overlayPayload,
  commandFor,
};
