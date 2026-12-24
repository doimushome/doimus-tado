"use strict";

// The session file: where the tado tokens live, how they are written and how
// they come back. Uses a temporary data directory — never the real ~/.doimus.

const { test, before, after, beforeEach } = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const session = require("../session");

let dataDir;
const previousDataDir = process.env.DOIMUS_DATA;

before(() => {
  dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "doimus-tado-test-"));
  process.env.DOIMUS_DATA = dataDir;
});

after(() => {
  session.__setSessionPath(null);
  delete process.env.DOIMUS_TADO_SESSION_FILE;
  if (previousDataDir === undefined) delete process.env.DOIMUS_DATA;
  else process.env.DOIMUS_DATA = previousDataDir;
  fs.rmSync(dataDir, { recursive: true, force: true });
});

beforeEach(() => {
  session.__setSessionPath(null);
  session.clear();
});

const TOKENS = {
  access_token: "access-token-1",
  refresh_token: "refresh-token-1",
  token_type: "bearer",
  scope: "home.user offline_access",
  expires_at: 4102444800,
};

test("the session file sits in the hub data directory by default", () => {
  assert.strictEqual(session.sessionFilePath(), path.join(dataDir, session.FILE_NAME));
});

test("save writes the tokens with mode 0600 and leaves no temporary file behind", () => {
  assert.strictEqual(session.save(TOKENS), true);

  const file = session.sessionFilePath();
  const mode = fs.statSync(file).mode & 0o777;
  assert.strictEqual(mode, 0o600, "the token file must not be world readable");
  assert.deepStrictEqual(fs.readdirSync(dataDir), [session.FILE_NAME]);

  const written = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.strictEqual(written.access_token, "access-token-1");
  assert.strictEqual(written.refresh_token, "refresh-token-1");
  assert.strictEqual(written.expires_at, 4102444800);
  assert.ok(written.saved_at > 0);
});

test("load returns what save wrote, and nothing when there is no session", () => {
  assert.strictEqual(session.load(), null);
  session.save(TOKENS);
  const loaded = session.load();
  assert.strictEqual(loaded.access_token, TOKENS.access_token);
  assert.strictEqual(loaded.refresh_token, TOKENS.refresh_token);
});

test("a corrupt or foreign file reads as not signed in instead of throwing", () => {
  fs.writeFileSync(session.sessionFilePath(), "{not json");
  assert.strictEqual(session.load(), null);

  fs.writeFileSync(session.sessionFilePath(), JSON.stringify({ something: "else" }));
  assert.strictEqual(session.load(), null);

  fs.writeFileSync(session.sessionFilePath(), JSON.stringify({ access_token: "only-access" }));
  assert.strictEqual(session.load(), null, "a session without a refresh token is useless");
});

test("save refuses a token set without a refresh token", () => {
  assert.strictEqual(session.save({ access_token: "only" }), false);
  assert.strictEqual(fs.existsSync(session.sessionFilePath()), false);
});

test("clear removes the session file", () => {
  session.save(TOKENS);
  assert.strictEqual(session.clear(), true);
  assert.strictEqual(session.load(), null);
  assert.strictEqual(fs.existsSync(session.sessionFilePath()), false);
});

test("the session path can be overridden by environment variable or by the test seam", () => {
  const custom = path.join(dataDir, "nested", "custom-session.json");
  session.__setSessionPath(custom);
  assert.strictEqual(session.sessionFilePath(), custom);
  assert.strictEqual(session.save(TOKENS), true);
  assert.strictEqual(fs.statSync(custom).mode & 0o777, 0o600);

  session.__setSessionPath(null);
  const fromEnv = path.join(dataDir, "from-env.json");
  process.env.DOIMUS_TADO_SESSION_FILE = fromEnv;
  assert.strictEqual(session.sessionFilePath(), fromEnv);
  assert.strictEqual(session.save(TOKENS), true);
  assert.strictEqual(session.load().refresh_token, TOKENS.refresh_token);
  delete process.env.DOIMUS_TADO_SESSION_FILE;
});
