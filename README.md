# doimus-tado

Control tado° smart thermostats and hot water from the Doimus app, through
tado's cloud API. **Requires internet access and a tado° account** — the tado
starter kit has no documented local API, so the cloud is the only way in.

## Setup

1. Install the plugin from the Doimus app's **Add plugin** catalog (or paste this
   repo's git URL under **Manual**).
2. Open the plugin's **Configure** screen and tap **Sign in with tado**.
3. The hub shows an address and a short code (for example
   `https://login.tado.com/oauth2/device?user_code=PS6X6R`). Open that address on
   a computer or phone browser, sign in with your own tado account (the one the
   tado app uses) and confirm the code.
4. The sign-in sheet closes on its own once tado confirms: the hub keeps the
   session and the zones on your account appear on the dashboard within a few
   seconds.
5. Save the plugin settings — the app runs the connection test and reports how
   many zones and homes it found.

Nothing is typed into the hub that tado does not itself ask for: there is no
password field, because tado signs you in on its own page — and tado's public
OAuth client has the password grant disabled, so there is no password flow to
use. If you fill in the optional **tado account e-mail**, the hub checks that the
account you authorized is that one: tado's device page confirms whichever
account is already signed in to tado.com, so this catches the "wrong browser
account" mistake.

The hub keeps the session token in `doimus-tado-session.json` under its data
directory (`DOIMUS_DATA`, default `~/.doimus`), mode `0600`, and renews it on its
own. Signing in again is only needed if tado revokes the session or you change
accounts.

## Config

| Field | Required | Description |
|---|---|---|
| Sign in with tado | no | The browser sign-in above. Nothing to type: the tado account page asks for the credentials. |
| tado account e-mail | no | Optional. When filled, the account that authorized must match it. |
| Poll interval | no | How often the hub reads the zone states, in seconds (default 60, minimum 15, maximum 600). |
| Hide hot-water zones | no | Leave hot-water zones out of the app and show only the heating zones (default off). |

All the settings besides the sign-in live under **Advanced**.

## Devices

| tado zone | Doimus type | Device id | Capabilities |
|---|---|---|---|
| Heating (`HEATING`) | `thermostat` | `tado-<homeId>-<zoneId>` | `temperature`, `target_temp`, `heating_state`, `heating_mode`, `online`, `schedule_resume`; `humidity` and `heating_power` only when the zone reports them |
| Hot water (`HOT_WATER`) | `water_heater` | `tado-<homeId>-<zoneId>` | `on`, `target_temp`, `heating_state`, `online`, `schedule_resume`; `temperature` only when the zone reports it |

How the tado values map:

| Doimus key | tado field |
|---|---|
| `temperature` | `sensorDataPoints.insideTemperature.celsius` |
| `humidity` | `sensorDataPoints.humidity.percentage` |
| `target_temp` | `setting.temperature.celsius` (an active overlay's value when the zone has none) |
| `heating_state` | `1` while `activityDataPoints.heatingPower.percentage > 0`, else `0` |
| `heating_mode` | `1` when `setting.power` is `ON`, `0` when `OFF` |
| `heating_power` | `activityDataPoints.heatingPower.percentage` (read-only row) |
| `on` (hot water) | `setting.power === "ON"` |
| `online` | `link.state === "ONLINE"` |
| `min_target_temp` / `max_target_temp` | the zone's own `/capabilities` range (heating 5–25 °C, hot water 30–65 °C when tado does not answer) |

- **Commands.** `target_temp` writes a tado *overlay* (`PUT
  /api/v2/homes/{home}/zones/{zone}/overlay`) with `power: "ON"` and the clamped
  temperature — the same thing the tado app does when you drag the dial on a zone
  that was off. `heating_mode` (heating zones) and `on` (hot water) write the same
  overlay with `power: "OFF"` / `"ON"`. **Resume tado schedule** deletes the overlay
  (`DELETE …/overlay`), handing the zone back to tado's own timetable.
- **Heating power readout.** Each heating zone's descriptor carries a read-only
  *Heating power* row (percent) and publishes `heating_power` for automations.
- **Offline.** A zone whose `link.state` is not `ONLINE` gets `online: false`;
  a failed poll marks every device offline and backs the polling off.
- **Multi-home.** Every home on the account is discovered; when there is more
  than one, device names carry the home (`Kitchen — Beach house`).
- **Refresh from tado.** The device screen offers a *Refresh from tado* action
  (declared in `package.json`), which reads every zone of the account at once
  instead of waiting for the next poll.
- **Device ids are stable** (`tado-<homeId>-<zoneId>`) — a rotated access token
  or a plugin restart never re-registers a device under a new id.

The descriptor (`metadata.ui`) is authoritative, so it carries the controls too:
the target stepper, the Off/Heat picker, the on/off toggle for hot water, the
readouts and the **Resume tado schedule** button.

### Overlay termination

An explicit change from the app is written with **`MANUAL`** termination —
`{"type": "MANUAL", "typeSkillBasedApp": "MANUAL"}` — so it holds until you (or an
automation) change it again, the behaviour of the tado app itself. tado also
accepts `TIMER` (with `durationInSeconds`), `NEXT_TIME_BLOCK` and `TADO_MODE`;
this plugin does not use them, because a manual set should not silently expire.
`Resume tado schedule` is the way back to the timetable.

## Notes on the protocol

What this plugin talks to, and where it was read from:

- **Sign-in:** tado's OAuth **device-authorization** grant —
  `POST https://login.tado.com/oauth2/device_authorize` (client id only, scope
  `offline_access`, no client secret), then
  `POST https://login.tado.com/oauth2/token` with
  `grant_type=urn:ietf:params:oauth:grant-type:device_code` until tado answers
  `authorization_pending` → access/refresh tokens. tado's public client has the
  OAuth **password grant disabled** (`unauthorized_client`, “The [password]
  Password grant has been disabled for this client”), which is why there is no
  email/password form here — an invented password flow would be dead on arrival.
- **Refresh:** `POST https://login.tado.com/oauth2/token` with
  `grant_type=refresh_token`; tado rotates the refresh token, so the new pair is
  persisted at once. An access token is refreshed a minute before its expiry and
  again (once) if a call answers `401`. A refresh refused with `invalid_grant`
  clears the stored session and asks the user to sign in again; a `5xx` keeps the
  refresh token for the next attempt.
- **API:** `https://my.tado.com` — `GET /api/v2/me` (homes), `GET
  /api/v2/homes/{id}/zones`, `GET /api/v2/homes/{id}/zoneStates` (every zone of a
  home in one call, wrapped in `zoneStates`), `GET
  /api/v2/homes/{id}/zones/{zone}/capabilities` (read once — limits do not change
  at runtime), `PUT`/`DELETE /api/v2/homes/{id}/zones/{zone}/overlay`.
- **Polling:** one `zoneStates` call per home per poll; the zone list is re-read
  every 30 minutes and pruned in the same pass, so a room added in the tado app
  shows up without a restart.
- The client id, the auth host and the API host can be overridden with
  `DOIMUS_TADO_CLIENT_ID`, `DOIMUS_TADO_AUTH_BASE` and `DOIMUS_TADO_API_BASE`.

### Not covered (yet)

- **tado X (Matter/Thread)** is **not** supported by this cloud plugin. tado X
  devices use a different API (`https://hops.tado.com`) with a different auth
  flow; see [tbrichant/homebridge-tado-x](https://github.com/tbrichant/homebridge-tado-x)
  for that generation. This plugin covers the tado v2 cloud API only.
- **Air-conditioning zones** (`AIR_CONDITIONING`) are skipped: they need modes,
  fan speeds and swing this plugin does not map yet.
- **Presence / geolocation** (`mobileDevices`, `presenceLock`), **open window**
  detection, **boost**, **child lock**, **temperature offset** and the tado
  **running-time / energy** reports are not used. Presence in particular was left
  out on purpose: it depends on the phone app's own geofencing, which is not
  reliable enough to drive a device the hub reports as truth.
- **Mode switching** (`HEATING` vs tado's schedule) is handled as an overlay with
  `MANUAL` termination, not as a schedule editor: this plugin never rewrites a
  tado timetable.

## Tests

```bash
npm test                 # node:test, 81 tests, no network
node --check index.js
```

The suite drives the plugin with a fake hub API and a fake tado transport that
records the API calls, plus a fake HTTP function for the OAuth requests, so
nothing leaves the process. The session file is written to a temporary
`DOIMUS_DATA` directory.

| File | Covers |
|---|---|
| `test/mapping.test.js` | state mapping (heating, hot water, offline), bounds, descriptors, overlay payloads |
| `test/session.test.js` | session file: mode 0600, atomic write, corrupt file, env/seam overrides |
| `test/auth.test.js` | device-authorization grant, refresh grant, terminal vs transient failures |
| `test/client.test.js` | bearer requests, expiry refresh, 401 replay, refresh rotation, error mapping |
| `test/plugin.test.js` | registration, polling, commands, setup actions, the sign-in flow, lifecycle |

## Credits

The tado cloud protocol was researched from these open-source projects, read —
not copied:

- [homebridge-plugins/homebridge-tado](https://github.com/homebridge-plugins/homebridge-tado)
  (MIT) — the Homebridge plugin for the tado v2 cloud API: the device-authorization
  flow, the `/api/v2` endpoints and the zone-state/overlay shapes.
- [wmalgadey/PyTado](https://github.com/wmalgadey/PyTado) (MIT) — the library behind
  Home Assistant's tado integration, used here to confirm the zone-state fields
  and the `typeSkillBasedApp` termination values.
- [mattdavis90/node-tado-client](https://github.com/mattdavis90/node-tado-client)
  (MIT) — response fixtures for `/api/v2/me`, zones and zone states.
- [tbrichant/homebridge-tado-x](https://github.com/tbrichant/homebridge-tado-x)
  (MIT) — how the newer tado X generation differs; it is out of scope here.

No code from these projects is included: see [NOTICE](./NOTICE) for the upstream
attribution and its licence text.

## License

MIT — see [LICENSE.md](./LICENSE.md).

tado is a trademark of tado GmbH. This plugin is not affiliated with, or endorsed
by, tado GmbH.
