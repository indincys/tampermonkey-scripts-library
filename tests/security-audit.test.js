const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const repoRoot = path.join(__dirname, "..");
const scriptsDir = path.join(repoRoot, "scripts");
const vendorDir = path.join(repoRoot, "vendor");
const EXPECTED_PREFIX =
  "https://raw.githubusercontent.com/indincys/tampermonkey-scripts-library/main/";

const scriptFiles = fs
  .readdirSync(scriptsDir)
  .filter((name) => name.endsWith(".user.js"))
  .sort();

assert.equal(scriptFiles.length, 14, `Expected 14 managed scripts, got ${scriptFiles.length}`);

function parseMeta(content) {
  const match = content.match(/\/\/ ==UserScript==\r?\n([\s\S]*?)\r?\n\/\/ ==\/UserScript==/);
  assert.ok(match, "Missing ==UserScript== header");
  const meta = {};
  for (const line of match[1].split(/\r?\n/)) {
    const m = line.trim().match(/^\/\/\s*@(\S+)\s*(.*)$/);
    if (!m) continue;
    const [, key, value] = m;
    if (!meta[key]) meta[key] = [];
    meta[key].push(value.trim());
  }
  return { meta, body: content.slice(match.index + match[0].length) };
}

for (const file of scriptFiles) {
  const fullPath = path.join(scriptsDir, file);
  const content = fs.readFileSync(fullPath, "utf8");

  // 1. Valid JS syntax
  new vm.Script(content, { filename: fullPath });

  const { meta, body } = parseMeta(content);
  const expectedScriptUrl = `${EXPECTED_PREFIX}scripts/${encodeURIComponent(file)}`;

  // 2. Self-hosted @downloadURL and @updateURL
  assert.deepEqual(
    meta.downloadURL,
    [expectedScriptUrl],
    `${file}: @downloadURL must point to self-hosted repo`
  );
  assert.deepEqual(
    meta.updateURL,
    [expectedScriptUrl],
    `${file}: @updateURL must point to self-hosted repo`
  );

  // 3. No third-party script registries in metadata URLs
  for (const key of ["downloadURL", "updateURL", "require", "resource"]) {
    for (const val of meta[key] || []) {
      assert.doesNotMatch(
        val,
        /(greasyfork\.org|sleazyfork\.org|openuserjs\.org|cdn\.jsdelivr\.net|cdnjs\.cloudflare\.com|unpkg\.com)/i,
        `${file}: third-party host forbidden in @${key}: ${val}`
      );
    }
  }

  // 4. Every @require must be vendored with matching #sha256= SRI hash
  for (const req of meta.require || []) {
    const m = req.match(
      /^https:\/\/raw\.githubusercontent\.com\/indincys\/tampermonkey-scripts-library\/main\/vendor\/([^#]+)#sha256=([0-9a-f]{64})$/
    );
    assert.ok(m, `${file}: @require must be vendored with #sha256=<64-hex>: ${req}`);
    const [, vendorName, expectedHash] = m;
    const vendorPath = path.join(vendorDir, vendorName);
    assert.ok(fs.existsSync(vendorPath), `${file}: missing vendored file ${vendorPath}`);
    const actualHash = crypto
      .createHash("sha256")
      .update(fs.readFileSync(vendorPath))
      .digest("hex");
    assert.equal(actualHash, expectedHash, `${file}: sha256 mismatch for vendor/${vendorName}`);
  }

  // 5. Forbidden dangerous patterns in body
  assert.doesNotMatch(body, /\beval\s*\(/, `${file}: eval() is forbidden`);
  assert.doesNotMatch(body, /\bnew\s+Function\s*\(/, `${file}: new Function() is forbidden`);
  assert.doesNotMatch(body, /car-back\.ttentau\.top/i, `${file}: car-back.ttentau.top relay is forbidden`);
  assert.doesNotMatch(
    body,
    /update\.greasyfork\.org\/scripts\/448472/i,
    `${file}: remote GreasyFork script injection is forbidden`
  );
  assert.doesNotMatch(
    body,
    /zucsid-rof-retsamdnarg-murof/i,
    `${file}: obfuscated anti-self-hosting redirect trap is forbidden`
  );
  assert.doesNotMatch(
    body,
    /greasyfork\.org\/scripts\/400250\.json/i,
    `${file}: remote GreasyFork version check is forbidden`
  );

  // 6. Never expose personal handle in author/namespace/body
  for (const key of ["author", "namespace"]) {
    for (const val of meta[key] || []) {
      assert.doesNotMatch(
        val,
        /indincys/i,
        `${file}: personal handle forbidden in @${key}: ${val}`
      );
    }
  }
  assert.doesNotMatch(body, /indincys/i, `${file}: personal handle forbidden in script body`);
}

console.log(`security-audit passed for all ${scriptFiles.length} self-hosted userscripts`);
