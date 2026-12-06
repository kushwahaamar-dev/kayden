/**
 * Property-based bug-history tests for Kayden frontend utilities and agent fetching.
 *
 * Covers every real bug-fix commit in `git log`:
 *   - 9568000: Fix Vercel deploy private key parsing (`normalizePrivateKey`)
 *   - 56027d2: Harden deploy API address parsing (`normalizeAddress`)
 *   - e841b8a: Normalize client env contract addresses (`cleanAddress`)
 *   - eaba4fb: Make dashboard show new agents reliably (`fetchAllAgentsBatched`)
 *
 * Run:
 *   node --test frontend/tests/bug_history.test.mjs
 */

import test from "node:test";
import assert from "node:assert/strict";
import module from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, "..");

module.registerHooks({
    resolve(specifier, context, nextResolve) {
        if ((specifier.startsWith("./") || specifier.startsWith("../")) && !path.extname(specifier)) {
            const base = context.parentURL ? path.dirname(fileURLToPath(context.parentURL)) : frontendDir;
            const candidate = path.resolve(base, `${specifier}.ts`);
            if (fs.existsSync(candidate)) {
                return { url: pathToFileURL(candidate).href, shortCircuit: true };
            }
        }
        return nextResolve(specifier, context);
    },
});

const { normalizeAddress, cleanAddress, normalizePrivateKey, isConfiguredAddress } = await import(
    pathToFileURL(path.join(frontendDir, "lib/env.ts")).href
);
const { fetchAllAgentsBatched } = await import(
    pathToFileURL(path.join(frontendDir, "lib/agentFetcher.ts")).href
);

// Deterministic PRNG (Mulberry32) so property tests are 100% reproducible
function makeRng(seed) {
    let a = seed >>> 0;
    return () => {
        a |= 0;
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

const HEX = "0123456789abcdefABCDEF";
function randomHex(rng, len) {
    let out = "";
    for (let i = 0; i < len; i++) out += HEX[Math.floor(rng() * HEX.length)];
    return out;
}

const WS_WRAPS = ["", " ", "\t", "\n", "\r\n", "   \n"];
const QUOTE_WRAPS = ["", "'", '"', "''", '""'];

test("commit 9568000: normalizePrivateKey strips whitespace/quotes and enforces strict 32-byte non-zero hex", () => {
    const rng = makeRng(0x9568000);

    // Property 1: Any valid 32-byte non-zero hex key wrapped in arbitrary whitespace/quotes normalizes cleanly
    for (let i = 0; i < 200; i++) {
        const rawKey = `0x${randomHex(rng, 64)}`;
        if (/^0x0{64}$/.test(rawKey)) continue;
        const wsL = WS_WRAPS[Math.floor(rng() * WS_WRAPS.length)];
        const wsR = WS_WRAPS[Math.floor(rng() * WS_WRAPS.length)];
        const qL = QUOTE_WRAPS[Math.floor(rng() * QUOTE_WRAPS.length)];
        const qR = QUOTE_WRAPS[Math.floor(rng() * QUOTE_WRAPS.length)];
        const dirty = `${wsL}${qL}${rawKey}${qR}${wsR}`;

        const normalized = normalizePrivateKey(dirty);
        assert.equal(normalized, rawKey);
        // Idempotence property
        assert.equal(normalizePrivateKey(normalized), normalized);
    }

    // Property 2: Invalid lengths, non-hex chars, empty/undefined, and all-zero key ALWAYS return null
    assert.equal(normalizePrivateKey(undefined), null);
    assert.equal(normalizePrivateKey(""), null);
    assert.equal(normalizePrivateKey(`0x${"0".repeat(64)}`), null);
    for (let i = 0; i < 100; i++) {
        const badLen = Math.floor(rng() * 63);
        assert.equal(normalizePrivateKey(`0x${randomHex(rng, badLen)}`), null);
        assert.equal(normalizePrivateKey(`0x${randomHex(rng, 63)}g`), null);
        assert.equal(normalizePrivateKey(randomHex(rng, 64)), null); // missing 0x
    }
});

test("commits 56027d2 & e841b8a: normalizeAddress and cleanAddress sanitize Vercel env values and preserve fallback", () => {
    const rng = makeRng(0x56027d2);
    const FALLBACK = "0x0000000000000000000000000000000000000001";

    // Property 1: Any valid 20-byte hex address wrapped in whitespace/quotes parses identically
    for (let i = 0; i < 200; i++) {
        const rawAddr = `0x${randomHex(rng, 40)}`;
        const wsL = WS_WRAPS[Math.floor(rng() * WS_WRAPS.length)];
        const wsR = WS_WRAPS[Math.floor(rng() * WS_WRAPS.length)];
        const qL = QUOTE_WRAPS[Math.floor(rng() * QUOTE_WRAPS.length)];
        const qR = QUOTE_WRAPS[Math.floor(rng() * QUOTE_WRAPS.length)];
        const dirty = `${wsL}${qL}${rawAddr}${qR}${wsR}`;

        assert.equal(normalizeAddress(dirty), rawAddr);
        assert.equal(cleanAddress(dirty, FALLBACK), rawAddr);
    }

    // Property 2: Malformed addresses return null / fallback
    for (let i = 0; i < 100; i++) {
        const bad = `0x${randomHex(rng, Math.floor(rng() * 39))}`;
        assert.equal(normalizeAddress(bad), null);
        assert.equal(cleanAddress(bad, FALLBACK), FALLBACK);
    }
    assert.equal(cleanAddress(undefined, FALLBACK), FALLBACK);
    assert.equal(cleanAddress('   "not-an-address"  \n', FALLBACK), FALLBACK);

    // Property 3: Placeholder addresses (0x000..0001..f) are never treated as configured
    assert.equal(isConfiguredAddress(FALLBACK), false);
    assert.equal(isConfiguredAddress("0x0000000000000000000000000000000000000000"), false);
    assert.equal(isConfiguredAddress("0x1111111111111111111111111111111111111111"), true);
});

test("commit eaba4fb: fetchAllAgentsBatched always sorts newest-first, survives relay/paymaster failures, and falls back on multicall error", async () => {
    const rng = makeRng(0xeaba4fb);
    const ADDRS = {
        agentHavenNFT: "0x1111111111111111111111111111111111111111",
        baseRelay: "0x2222222222222222222222222222222222222222",
        paymaster: "0x3333333333333333333333333333333333333333",
    };

    for (let trial = 0; trial < 50; trial++) {
        const count = Math.floor(rng() * 15) + 1;
        const failConfigMulticall = rng() < 0.5;
        const failRelay = rng() < 0.5;
        const failPaymaster = rng() < 0.5;
        // Randomly drop one agent's config to verify per-agent isolation
        const missingId = rng() < 0.4 ? Math.floor(rng() * count) + 1 : -1;

        const mkConfig = (id) => ({
            name: `Agent-${id}`,
            strategyHash: `Qm${id}`,
            heartbeatInterval: 60n,
            boundAccount: "0x4444444444444444444444444444444444444444",
            totalEarnings: 0n,
            totalActions: 0n,
            active: true,
        });

        const mockClient = {
            async readContract({ functionName, args }) {
                if (functionName === "totalAgents") return BigInt(count);
                if (functionName === "getAgentConfig") {
                    const id = Number(args[0]);
                    if (id === missingId) throw new Error("nonexistent");
                    return mkConfig(id);
                }
                throw new Error(`unexpected ${functionName}`);
            },
            async multicall({ contracts }) {
                const fn = contracts[0]?.functionName;
                if (fn === "getAgentConfig" && failConfigMulticall) {
                    throw new Error("multicall reverted");
                }
                if ((fn === "getAgentStats" || fn === "getLastAction") && failRelay) {
                    throw new Error("relay unavailable");
                }
                if (fn === "getAgentGasStats" && failPaymaster) {
                    throw new Error("paymaster unavailable");
                }
                return contracts.map((c) => {
                    const id = Number(c.args[0]);
                    if (c.functionName === "getAgentConfig") {
                        return id === missingId
                            ? { status: "failure" }
                            : { status: "success", result: mkConfig(id) };
                    }
                    if (c.functionName === "getAgentStats") {
                        return { status: "success", result: [BigInt(id), BigInt(id) * 10n ** 18n, 1700000000n, true] };
                    }
                    if (c.functionName === "getLastAction") {
                        return { status: "success", result: { actionType: id % 5 } };
                    }
                    if (c.functionName === "getAgentGasStats") {
                        return { status: "success", result: [10n ** 17n, 0n, true] };
                    }
                    return { status: "failure" };
                });
            },
        };

        const agents = await fetchAllAgentsBatched(mockClient, ADDRS);

        // Property 1: Every existing agent appears regardless of relay/paymaster/multicall failures
        const expectedCount = missingId === -1 ? count : count - 1;
        assert.equal(agents.length, expectedCount);

        // Property 2: Strictly sorted newest-first (descending IDs)
        for (let i = 1; i < agents.length; i++) {
            assert.ok(agents[i - 1].id > agents[i].id, "agents must be sorted newest-first");
        }

        // Property 3: When relay fails, earnings/actions gracefully default to 0 while agent remains active
        if (failRelay) {
            for (const a of agents) {
                assert.equal(a.totalActions, 0);
                assert.equal(a.totalEarnings, 0);
                assert.equal(a.active, true);
            }
        }
    }
});
