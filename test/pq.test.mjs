// verifyPq: a stamped record's post-quantum signature, checked locally. The
// API is stubbed; the signature rules and the pinned key are the package's.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  isPqRecordId,
  memoNamesRecord,
  pinnedKeyConsistent,
  pqVerifierAvailable,
  verifyWithKey,
  PQ_PUBLIC_KEY,
  PQ_FINGERPRINT,
} from "../pq.js";
// index.js imports zod, a peer the consumer supplies, so it is not imported
// here; test/plugin.test.mjs reads it as text and checks the action exists.
import { verifyPq } from "../client.js";

const realFetch = global.fetch;
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const H = (c) => c.repeat(64);
const available = pqVerifierAvailable();
const needs = available ? {} : { skip: `Node ${process.version} has no SLH-DSA (24.8.0 or later)` };

test("record ids and memos", () => {
  assert.equal(isPqRecordId("decision", "2026-12-09"), true);
  assert.equal(isPqRecordId("decision", "2026-13-01"), false);
  assert.equal(isPqRecordId("strategy", `2026-12-09:${H("a")}`), true);
  assert.equal(isPqRecordId("monthly", "2026-11-02"), false);
  const memo = `vaultbags:alloc:v1:2026-12-09:g31s33u36:${H("c")}`;
  assert.equal(memoNamesRecord("decision", "2026-12-09", memo), true);
  assert.equal(memoNamesRecord("decision", "2026-12-08", memo), false);
  assert.equal(memoNamesRecord("claims", "2026-12-09", memo), false);
});

test("the pinned key is the one its fingerprint names", () => {
  assert.equal(pinnedKeyConsistent(), true);
  assert.equal(Buffer.from(PQ_PUBLIC_KEY, "base64").length, 32);
  assert.match(PQ_FINGERPRINT, /^[0-9a-f]{64}$/);
});

const DAY = "2026-12-09";
const MEMO = `vaultbags:alloc:v1:${DAY}:g31s33u36:${H("c")}`;
const TX = "5".repeat(87);

function keyPair() {
  const k = crypto.generateKeyPairSync("slh-dsa-sha2-128f");
  const raw = k.publicKey.export({ type: "spki", format: "der" }).subarray(18);
  return {
    testKey: { publicKey: raw.toString("base64"), fingerprint: crypto.createHash("sha256").update(raw).digest("hex") },
    sign: (m) => crypto.sign(null, Buffer.from(m), k.privateKey).toString("base64"),
  };
}

async function run(answer, { status = 200, input = { kind: "decision", id: DAY } } = {}) {
  const { testKey, sign } = keyPair();
  global.fetch = async () => (status === 200 ? json(answer({ testKey, sign })) : json({ error: "No post-quantum signature" }, status));
  try {
    return await verifyPq({ config: {} }, input, { testKey });
  } finally {
    global.fetch = realFetch;
  }
}
const good = ({ testKey, sign }) => ({
  kind: "decision",
  id: DAY,
  key: { fingerprint: testKey.fingerprint },
  message: `vaultbags:pq:v1:${MEMO}`,
  signature: sign(`vaultbags:pq:v1:${MEMO}`),
  receipt: { tx: TX },
});

test("a valid signature over this record's stamp holds, and says what it does not prove", needs, async () => {
  const r = await run(good);
  assert.equal(r.signed, true);
  assert.equal(r.signatureValid, true);
  assert.equal(r.memo, MEMO);
  assert.equal(r.anchorProvenHere, false);
  assert.match(r.finishTheCheck.explorer, /^https:\/\/solscan\.io\/tx\//);
  assert.match(r.finishTheCheck.command, /verify pq decision 2026-12-09$/);
});

test("a signature over something else does not hold", needs, async () => {
  const r = await run((x) => ({ ...good(x), signature: x.sign("something else") }));
  assert.equal(r.signatureValid, false);
});

test("a key this package does not pin does not hold", needs, async () => {
  const r = await run((x) => ({ ...good(x), key: { fingerprint: H("9") } }));
  assert.equal(r.signatureValid, false);
  assert.equal(r.keyPinned, false);
});

test("another day's stamp does not hold, even validly signed", needs, async () => {
  const other = `vaultbags:alloc:v1:2026-12-08:g31s33u36:${H("c")}`;
  const r = await run((x) => ({ ...good(x), message: `vaultbags:pq:v1:${other}`, signature: x.sign(`vaultbags:pq:v1:${other}`) }));
  assert.equal(r.signatureValid, false);
  assert.equal(r.memoNamesRecord, false);
  assert.equal(r.memo, null);
});

test("an answer for another record does not hold", needs, async () => {
  const r = await run((x) => ({ ...good(x), id: "2026-12-08" }));
  assert.equal(r.signatureValid, false);
  assert.equal(r.sameRecord, false);
});

test("a malformed transaction gets no link", needs, async () => {
  const r = await run((x) => ({ ...good(x), receipt: { tx: "javascript:alert(1)" } }));
  assert.equal(r.finishTheCheck.explorer, null);
});

test("not signed yet says so", needs, async () => {
  const r = await run(good, { status: 404 });
  assert.equal(r.signed, false);
  assert.match(r.reason, /not signed yet/);
});

test("a bad id is refused before any request", async () => {
  let asked = false;
  global.fetch = async () => {
    asked = true;
    return json({});
  };
  try {
    const r = await verifyPq({ config: {} }, { kind: "decision", id: "2026-12-9" });
    assert.equal(r.signatureValid, false);
    assert.equal(asked, false);
  } finally {
    global.fetch = realFetch;
  }
});

test("signatures: only the key's own", needs, () => {
  const { testKey, sign } = keyPair();
  assert.equal(verifyWithKey(testKey.publicKey, "m", sign("m")), true);
  assert.equal(verifyWithKey(testKey.publicKey, "n", sign("m")), false);
  assert.equal(verifyWithKey(PQ_PUBLIC_KEY, "m", sign("m")), false);
});
