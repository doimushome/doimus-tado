"use strict";

// Where the tado session lives.
//
// The session is the pair of OAuth tokens tado hands out — never a password,
// and never the plugin config. It is written under the hub's data directory
// (DOIMUS_DATA, defaulting to ~/.doimus), mode 0600, through a temporary file
// renamed into place so a crash mid-write cannot leave a half-written session.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const FILE_NAME = "doimus-tado-session.json";

let overridePath = null;

function sessionFilePath() {
  if (overridePath) return overridePath;
  if (process.env.DOIMUS_TADO_SESSION_FILE) return process.env.DOIMUS_TADO_SESSION_FILE;
  const dir = process.env.DOIMUS_DATA || path.join(os.homedir(), ".doimus");
  return path.join(dir, FILE_NAME);
}

// Test seam: pin the session to a path of the test's choosing. Never called by
// the hub.
function __setSessionPath(file) {
  overridePath = file || null;
}

function load() {
  try {
    const raw = JSON.parse(fs.readFileSync(sessionFilePath(), "utf8"));
    if (!raw || typeof raw !== "object") return null;
    if (typeof raw.refresh_token !== "string" || !raw.refresh_token) return null;
    return raw;
  } catch (_) {
    // No session yet, or a file that is not ours: both read as "not signed in".
    return null;
  }
}

// Returns true when the session reached the disk. The caller decides what to
// log; a failed write must never fail the plugin (the tokens stay in memory).
function save(tokens) {
  if (!tokens || !tokens.refresh_token) return false;
  const file = sessionFilePath();
  const tmp = `${file}.${process.pid}.tmp`;
  const record = {
    access_token: String(tokens.access_token || ""),
    refresh_token: String(tokens.refresh_token),
    token_type: String(tokens.token_type || "bearer"),
    scope: String(tokens.scope || ""),
    expires_at: Number.isFinite(Number(tokens.expires_at)) ? Number(tokens.expires_at) : 0,
    saved_at: Math.floor(Date.now() / 1000),
  };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmp, file);
    return true;
  } catch (_) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch (_ignored) {
      // Best effort: the temp file is cleaned up on the next write anyway.
    }
    return false;
  }
}

function clear() {
  try {
    fs.rmSync(sessionFilePath(), { force: true });
    return true;
  } catch (_) {
    return false;
  }
}

module.exports = { FILE_NAME, sessionFilePath, load, save, clear, __setSessionPath };
