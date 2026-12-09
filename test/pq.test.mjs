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
// The answer of /api/pq/<kind>/<id>: one signature per published key.
const entry = (fingerprint, message, signature) => ({ key: { fingerprint }, message, signature, signedAt: "2026-12-09T01:00:00Z" });
const answer = (signatures, over = {}) => ({ kind: "decision", id: DAY, algorithm: "SLH-DSA-SHA2-128f", signatures, receipt: { tx: TX }, ...over });
const good = ({ testKey, sign }) => answer([entry(testKey.fingerprint, `vaultbags:pq:v1:${MEMO}`, sign(`vaultbags:pq:v1:${MEMO}`))]);

test("a valid signature over this record's stamp holds, and says what it does not prove", needs, async () => {
  const r = await run(good);
  assert.equal(r.signed, true);
  assert.equal(r.signatureValid, true);
  assert.equal(r.memo, MEMO);
  assert.equal(r.anchorProvenHere, false);
  assert.match(r.finishTheCheck.explorer, /^https:\/\/solscan\.io\/tx\//);
  assert.match(r.finishTheCheck.command, /verify pq decision 2026-12-09$/);
  assert.equal(r.signedAt, "2026-12-09T01:00:00Z");
});

test("beside another key's signature, the pinned key's one is the one checked", needs, async () => {
  const r = await run((x) => answer([entry(H("9"), `vaultbags:pq:v1:${MEMO}`, "AAAA"), ...good(x).signatures]));
  assert.equal(r.signatureValid, true);
});

test("a bad signature by the pinned key does not hold beside a good one by another key", needs, async () => {
  const msg = `vaultbags:pq:v1:${MEMO}`;
  const r = await run((x) => answer([entry(H("9"), msg, x.sign(msg)), entry(x.testKey.fingerprint, msg, x.sign("other"))]));
  assert.equal(r.signatureValid, false);
});

test("two signatures by the pinned key do not hold: a record carries one per key", needs, async () => {
  const r = await run((x) => answer([...good(x).signatures, ...good(x).signatures]));
  assert.equal(r.signatureValid, false);
  assert.equal(r.keyPinned, true);
  assert.match(r.summary, /one per key/);
});

test("an answer without a signatures list does not hold", needs, async () => {
  const r = await run((x) => {
    const { signatures, ...rest } = good(x);
    return { ...rest, ...signatures[0] };
  });
  assert.equal(r.signatureValid, false);
  assert.equal(r.signed, null, "an answer with no list does not say the record is signed");
});

test("an answer listing more signatures than it reads is not checked in part", needs, async () => {
  const r = await run((x) => answer([...good(x).signatures, ...Array.from({ length: 8 }, () => entry(H("9"), "x", "AAAA"))]));
  assert.equal(r.signatureValid, null);
});

test("a signature over something else does not hold", needs, async () => {
  const r = await run((x) => answer([entry(x.testKey.fingerprint, `vaultbags:pq:v1:${MEMO}`, x.sign("something else"))]));
  assert.equal(r.signatureValid, false);
  assert.equal(r.signed, true, "it carries a signature; that the signature fails is signatureValid");
});

test("a record signed only by a key this package does not pin is not checked, and says why", needs, async () => {
  const r = await run((x) => answer([entry(H("9"), `vaultbags:pq:v1:${MEMO}`, x.sign(`vaultbags:pq:v1:${MEMO}`))]));
  assert.equal(r.signatureValid, null);
  assert.equal(r.keyPinned, false);
  assert.equal(r.signed, true, "the record carries a signature, by another key");
  assert.match(r.reason, /update the plugin/);
});

test("another day's stamp does not hold, even validly signed", needs, async () => {
  const other = `vaultbags:alloc:v1:2026-12-08:g31s33u36:${H("c")}`;
  const r = await run((x) => answer([entry(x.testKey.fingerprint, `vaultbags:pq:v1:${other}`, x.sign(`vaultbags:pq:v1:${other}`))]));
  assert.equal(r.signatureValid, false);
  assert.equal(r.memoNamesRecord, false);
  assert.equal(r.memo, null);
});

test("an answer for another record does not hold", needs, async () => {
  const r = await run((x) => ({ ...good(x), id: "2026-12-08" }));
  assert.equal(r.signatureValid, false);
  assert.equal(r.sameRecord, false);
  assert.equal(r.signed, null, "an answer about another record says nothing of this one");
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
    assert.equal(r.signed, null);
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
