import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { encodeAbiParameters, encodeFunctionData, toFunctionSelector, zeroHash } from "viem";
import { C, DAY, startChain, usd } from "./chain.mjs";
import { keyFrom, newCode, readCode, sign } from "../lib/lms.mjs";
import { newAgent, requestPay, rollTo } from "../lib/rules.mjs";

let c, owner, agent, shop, stranger, token, factory, vault;
before(async () => {
  c = await startChain(8611);
  [owner, agent, shop, stranger] = await Promise.all([c.user(), c.user(), c.user(), c.user()]);
  token = await c.deploy(owner, "TestToken");
  factory = await c.deploy(owner, "LassoFactory");
});
after(() => c?.stop());

const V = (w, fn, args) => c.send(w, "LassoVault", vault, fn, args);
const A = () => c.read("LassoVault", vault, "getAgent", [agent.account.address]);
const pay = (n, to = shop.account.address) => V(agent, "pay", [to, usd(n), zeroHash]);
const add = (start = 5, max = 100, days = 3) =>
  V(owner, "addAgent", [agent.account.address, usd(start), usd(max), days, [shop.account.address]]);
const bal = (a) => c.read("TestToken", token, "balanceOf", [a]);
const fails = (p, name) => assert.rejects(p, (e) => { assert.match(String(e), new RegExp(name)); return true; });

beforeEach(async () => {
  await c.nextDay();
  vault = await c.send(owner, "LassoFactory", factory, "createVault", [token]);
  await c.send(owner, "TestToken", token, "mint", [owner.account.address, usd(1000)]);
  await c.send(owner, "TestToken", token, "approve", [vault, usd(500)]);
  await V(owner, "deposit", [usd(500)]);
});

test("factory lists the vault under its creator", async () => {
  const mine = await c.read("LassoFactory", factory, "vaultsOf", [owner.account.address]);
  assert.equal(mine.at(-1), vault);
  assert.equal(await c.read("LassoFactory", factory, "vaultCount"), BigInt(mine.length));
  assert.equal(await c.read("LassoVault", vault, "owner"), owner.account.address);
});

test("a payment inside the rules moves money and is recorded", async () => {
  await add();
  const before = await bal(shop.account.address);
  assert.equal(await pay(2), true);
  assert.equal((await bal(shop.account.address)) - before, usd(2));
  const a = await A();
  assert.equal(a.spentToday, usd(2));
  assert.equal(a.paidCount, 1n);
});

test("an unapproved recipient is blocked, no money moves, the breach stays on record", async () => {
  await add();
  assert.equal(await pay(1, stranger.account.address), false);
  assert.equal(await bal(vault), usd(500));
  const a = await A();
  assert.equal(a.blockedCount, 1n);
  assert.equal(a.strikes, 1);
});

test("the daily limit counts the sum of the day, not each payment", async () => {
  await add();
  assert.equal(await pay(3), true);
  assert.equal(await pay(2), true);
  assert.equal(await pay(0.01), false);
  assert.equal(await bal(vault), usd(495));
});

test("three clean days double the limit and the ceiling is never passed", async () => {
  await add(5, 12, 3);
  for (const expected of [5, 5, 10, 10, 10, 12, 12, 12, 12]) {
    assert.equal(await pay(4), true);
    await c.nextDay();
    assert.equal((await A()).limit, usd(expected));
  }
});

test("idle days and dust spending do not count as clean", async () => {
  await add(5, 100, 1);
  await c.nextDay(30);
  assert.equal((await A()).limit, usd(5));
  await pay(1.24);
  await c.nextDay();
  assert.equal((await A()).limit, usd(5));
  await pay(1.25);
  await c.nextDay();
  assert.equal((await A()).limit, usd(10));
});

test("a breach halves the limit, clears the streak, and never goes below the start", async () => {
  await add(5, 100, 1);
  for (const n of [5, 10]) { await pay(n); await c.nextDay(); }
  assert.equal((await A()).limit, usd(20));
  assert.equal(await pay(21), false);
  assert.equal((await A()).limit, usd(10));
  assert.equal(await pay(11), false);
  assert.equal((await A()).limit, usd(5));
  await c.nextDay();
  assert.equal((await A()).limit, usd(5));
});

test("three strikes pause the agent until the owner resumes it", async () => {
  await add();
  for (let i = 0; i < 3; i++) assert.equal(await pay(50), false);
  assert.equal((await A()).paused, true);
  await fails(pay(1), "AgentIsPaused");
  await V(owner, "resumeAgent", [agent.account.address]);
  assert.equal(await pay(1), true);
});

test("revoke stops the agent at once and old recipients do not come back", async () => {
  await add();
  await V(owner, "revokeAgent", [agent.account.address]);
  await fails(pay(1), "NotActive");
  await V(owner, "addAgent", [agent.account.address, usd(5), usd(100), 3, []]);
  assert.equal(await c.read("LassoVault", vault, "isAllowed", [agent.account.address, shop.account.address]), false);
});

test("revoking and adding again on the same day does not refresh the daily limit", async () => {
  await add();
  await pay(5);
  await V(owner, "revokeAgent", [agent.account.address]);
  await add();
  assert.equal(await pay(1), false);
});

test("recipients can be listed, added and removed", async () => {
  await add();
  const a = agent.account.address, s = shop.account.address, x = stranger.account.address, o = c.user;
  const list = () => c.read("LassoVault", vault, "recipientsOf", [a]);
  const third = (await o()).account.address;
  for (const r of [x, third, x]) await V(owner, "setRecipient", [a, r, true]);
  assert.deepEqual(await list(), [s, x, third]);
  await V(owner, "setRecipient", [a, s, false]);
  assert.deepEqual(await list(), [third, x]);
  await V(owner, "setRecipient", [a, x, false]);
  await V(owner, "setRecipient", [a, x, false]);
  assert.deepEqual(await list(), [third]);
  assert.equal(await pay(1), false);
  assert.equal(await pay(1, third), true);
});

test("lowering the ceiling cuts the current limit", async () => {
  await add(5, 100, 1);
  await pay(5); await c.nextDay();
  await V(owner, "setCeiling", [agent.account.address, usd(3)]);
  assert.equal((await A()).limit, usd(3));
  assert.equal(await pay(4), false);
});

test("the owner can withdraw everything while an agent is active", async () => {
  await add();
  await V(owner, "withdraw", [owner.account.address, usd(500)]);
  assert.equal(await bal(vault), 0n);
  await fails(pay(1), "InsufficientVaultBalance");
  assert.equal((await A()).blockedCount, 0n);
});

test("nobody but the owner can manage the vault", async () => {
  await add();
  const x = stranger.account.address, a = agent.account.address;
  for (const w of [stranger, agent])
    for (const [fn, args] of [["withdraw", [x, 1n]], ["addAgent", [x, 1n, 1n, 1, []]], ["setRecipient", [a, x, true]], ["setCeiling", [a, usd(999)]], ["pauseAgent", [a]], ["resumeAgent", [a]], ["revokeAgent", [a]]])
      await fails(V(w, fn, args), "NotOwner");
  await fails(V(stranger, "pay", [x, 1n, zeroHash]), "NotActive");
});

test("preview tells the agent the outcome without touching its record", async () => {
  await add();
  const p = (to, n) => c.read("LassoVault", vault, "preview", [agent.account.address, to, usd(n)]);
  assert.deepEqual([await p(shop.account.address, 5), await p(stranger.account.address, 1), await p(shop.account.address, 6)], [0, 1, 2]);
  assert.equal((await A()).blockedCount, 0n);
});

test("the example rules engine matches the contract over 120 random steps", async () => {
  await add(5, 60, 2);
  const day = async () => Number((await c.pub.getBlock()).timestamp) / DAY | 0;
  let sim = newAgent({ start: usd(5), max: usd(60), cleanDays: 2, day: await day() });
  let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  let funds = usd(500);
  for (let i = 0; i < 120; i++) {
    const r = rnd();
    if (r < 0.4) await c.nextDay(r < 0.05 ? 3 : 1);
    else {
      const paused = (await A()).paused;
      if (paused) { await V(owner, "resumeAgent", [agent.account.address]); sim = { ...sim, paused: false, strikes: 0 }; }
      const allowed = rnd() > 0.06;
      const amount = usd(Math.ceil(Number((await A()).limit) / 1e6 * (rnd() * 0.75) * 100 + 1) / 100);
      if (amount > funds) { await c.send(owner, "TestToken", token, "mint", [vault, usd(500)]); funds += usd(500); }
      const ok = await pay(Number(amount) / 1e6, allowed ? shop.account.address : stranger.account.address);
      const res = requestPay(sim, { amount, allowed, day: await day() });
      sim = res.agent;
      assert.equal(ok, res.ok);
      if (ok) funds -= amount;
    }
    const a = await A(), s = rollTo(sim, await day());
    assert.deepEqual(
      [a.limit, a.cleanStreak, a.strikes, a.spentToday, a.paused, a.blockedCount, a.paidCount],
      [s.limit, s.streak, s.strikes, s.spent, s.paused, BigInt(s.blocked), BigInt(s.paid)], `step ${i}`);
  }
});

// ------------------------------------------------------------ second owner key

const freshKey = () => keyFrom(readCode(newCode()));
const call = (fn, args = []) => encodeFunctionData({ abi: C.LassoVault.abi, functionName: fn, args });
const signed = async (key, leaf, command, at = vault) => sign(key, leaf, await c.read("LassoVault", at, "ownerKeyMessage", [command]));
const proofOf = (key, leaf = 0, at) => signed(key, leaf, encodeAbiParameters([{ type: "bytes16" }, { type: "bytes32" }], [key.id, key.root]), at);
const setKey = async (key) => V(owner, "setOwnerKey", [key.id, key.root, await proofOf(key)]);
const confirm = async (key, leaf, command, w = owner) => V(w, "confirm", [command, await signed(key, leaf, command)]);
const flip = (sig, byte) => sig.slice(0, 2 + byte * 2) + (parseInt(sig.substr(2 + byte * 2, 2), 16) ^ 1).toString(16).padStart(2, "0") + sig.slice(4 + byte * 2);

test("the signature check accepts the published RFC 8554 example and nothing close to it", async () => {
  const v = JSON.parse(readFileSync(new URL("./rfc8554.json", import.meta.url), "utf8"));
  const lib = await c.deploy(owner, "LmsHarness");
  const ok = async (sig, message = v.message, root = v.root) => (await c.read("LmsHarness", lib, "verify", [v.id, root, message, sig]))[0];
  assert.equal(await ok(v.signature), true);
  // one flipped bit in: leaf, type, randomizer, first chain, checksum chain, tree type, path, last byte
  for (const at of [3, 7, 8, 40, 40 + 66 * 32, 2187, 2188, 2507]) assert.equal(await ok(flip(v.signature, at)), false, `byte ${at}`);
  assert.equal(await ok(v.signature, flip(v.message, 0)), false);
  assert.equal(await ok(v.signature, v.message, flip(v.root, 31)), false);
  assert.equal(await ok(v.signature.slice(0, -2)), false);
  assert.equal(await ok(v.signature + "00"), false);
  const key = await freshKey();
  for (const leaf of [0, 1, 512, 1023]) for (const message of ["0x", "0xab", v.message])
    assert.deepEqual(await c.read("LmsHarness", lib, "verify", [key.id, key.root, message, sign(key, leaf, message)]), [true, leaf]);
});

test("with a second key, the wallet alone cannot move money or loosen a rule", async () => {
  await add(5, 100);
  const key = await freshKey();
  await setKey(key);
  const me = owner.account.address, bot = agent.account.address;
  await V(owner, "pauseAgent", [bot]);
  const blocked = [["withdraw", [me, usd(1)]], ["addAgent", [stranger.account.address, usd(5), usd(5), 1, []]], ["setRecipient", [bot, me, true]],
    ["setCeiling", [bot, usd(200)]], ["resumeAgent", [bot]], ["removeOwnerKey", []], ["setOwnerKey", [key.id, key.root, "0x"]]];
  for (const [fn, args] of blocked) await fails(V(owner, fn, args), "SecondKeyRequired");
  assert.equal(await bal(vault), usd(500));
  let leaf = 1;
  for (const [fn, args] of blocked.slice(0, 5)) await confirm(key, leaf++, call(fn, args));
  assert.equal(await bal(vault), usd(499));
  assert.equal((await A()).maxLimit, usd(200));
  assert.equal((await A()).paused, false);
});

test("stopping an agent never needs the second key", async () => {
  await add(5, 100);
  await setKey(await freshKey());
  const bot = agent.account.address;
  await V(owner, "setCeiling", [bot, usd(50)]);
  await V(owner, "setRecipient", [bot, shop.account.address, false]);
  await V(owner, "pauseAgent", [bot]);
  await V(owner, "revokeAgent", [bot]);
  assert.equal((await A()).active, false);
});

test("a second-key signature works once, for one command, on one vault, from the owner", async () => {
  const key = await freshKey(), other = await freshKey();
  await setKey(key);
  const cmd = call("withdraw", [shop.account.address, usd(1)]), more = call("withdraw", [shop.account.address, usd(2)]);
  const sig = await signed(key, 5, cmd);
  await fails(V(owner, "confirm", [more, sig]), "BadSecondSignature");
  await fails(V(stranger, "confirm", [cmd, sig]), "NotOwner");
  await fails(confirm(other, 6, cmd), "BadSecondSignature");
  await V(owner, "confirm", [cmd, sig]);
  await fails(V(owner, "confirm", [cmd, sig]), "BadSecondSignature");
  await fails(confirm(key, 4, cmd), "BadSecondSignature"); // skipped leaves are dead too
  await fails(V(owner, "withdraw", [shop.account.address, usd(1)]), "SecondKeyRequired"); // nothing stays open
  await fails(confirm(key, 6, call("withdraw", [shop.account.address, usd(9999)])), "TransferFailed");
  await fails(confirm(key, 7, call("startKeyRecovery")), "BadConfig"); // commands that do not need it are refused
  const second = await c.send(owner, "LassoFactory", factory, "createVault", [token]);
  await c.send(owner, "LassoVault", second, "setOwnerKey", [other.id, other.root, await proofOf(other, 0, second)]);
  await fails(c.send(owner, "LassoVault", second, "confirm", [cmd, await signed(other, 1, cmd)]), "BadSecondSignature");
});

test("a key is only accepted with proof that someone holds it, and never twice", async () => {
  const a = await freshKey(), b = await freshKey();
  await fails(V(owner, "setOwnerKey", [a.id, a.root, await proofOf(b)]), "BadSecondSignature");
  await fails(V(stranger, "setOwnerKey", [a.id, a.root, await proofOf(a)]), "NotOwner");
  await setKey(a);
  await confirm(a, 1, call("setOwnerKey", [b.id, b.root, await proofOf(b)]));
  await fails(confirm(a, 2, call("removeOwnerKey")), "BadSecondSignature");
  await confirm(b, 1, call("removeOwnerKey"));
  await fails(setKey(a), "BadConfig");
  await V(owner, "withdraw", [owner.account.address, usd(1)]); // back to the wallet alone
});

test("a lost second key can be removed after 30 days, and the key can stop that", async () => {
  const key = await freshKey();
  await fails(V(owner, "startKeyRecovery"), "NoSecondKey");
  await setKey(key);
  await fails(V(stranger, "startKeyRecovery"), "NotOwner");
  await V(owner, "startKeyRecovery");
  await fails(V(owner, "startKeyRecovery"), "BadConfig");
  await c.nextDay(29);
  await fails(V(owner, "finishKeyRecovery"), "RecoveryNotReady");
  // the holder of the key stops it from any wallet
  await V(stranger, "cancelKeyRecovery", [await signed(key, 1, toFunctionSelector("cancelKeyRecovery()"))]);
  await c.nextDay(5);
  await fails(V(owner, "finishKeyRecovery"), "RecoveryNotReady");
  await V(owner, "startKeyRecovery");
  await confirm(key, 2, call("withdraw", [owner.account.address, usd(1)])); // using the key stops it as well
  await fails(V(owner, "finishKeyRecovery"), "RecoveryNotReady");
  await V(owner, "startKeyRecovery");
  await c.nextDay(31);
  await fails(V(stranger, "finishKeyRecovery"), "NotOwner");
  await V(owner, "finishKeyRecovery");
  await V(owner, "withdraw", [owner.account.address, usd(499)]);
});
