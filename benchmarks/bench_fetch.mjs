#!/usr/bin/env node
/**
 * Repeatable benchmark for the Kayden dashboard agent-fetching hot path.
 *
 * Compares:
 *   - Baseline (pre-overhaul): 4 sequential RPC round-trips (totalAgents -> config multicall
 *     -> relay multicall -> paymaster multicall) and O(N) sequential readContract fallback.
 *   - Optimized (production `fetchAllAgentsBatched`): 2 RPC round-trips (totalAgents ->
 *     parallel config + relay + paymaster multicalls) and parallel fallback on multicall error.
 *
 * Run:
 *   node benchmarks/bench_fetch.mjs
 */

import module from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { performance } from "node:perf_hooks";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const frontendDir = path.resolve(__dirname, "../frontend");

// Resolve extensionless relative TS imports in Node 24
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

const { fetchAllAgentsBatched, parseAgent } = await import(
    pathToFileURL(path.join(frontendDir, "lib/agentFetcher.ts")).href
);
const { AGENT_HAVEN_NFT_ABI, BASE_RELAY_ABI, PAYMASTER_ABI } = await import(
    pathToFileURL(path.join(frontendDir, "lib/contracts.ts")).href
);

const TEST_ADDRESSES = {
    agentHavenNFT: "0x1111111111111111111111111111111111111111",
    baseRelay: "0x2222222222222222222222222222222222222222",
    paymaster: "0x3333333333333333333333333333333333333333",
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeMockClient({ count, rttMs, failConfigMulticall = false }) {
    let rpcCalls = 0;
    const mkConfig = (id) => ({
        name: `Agent #${id}`,
        strategyHash: `QmStrat${id}`,
        heartbeatInterval: 60n,
        boundAccount: "0x4444444444444444444444444444444444444444",
        totalEarnings: BigInt(id) * 10n ** 18n,
        totalActions: BigInt(id * 2),
        active: true,
    });

    return {
        get rpcCalls() {
            return rpcCalls;
        },
        async readContract({ functionName, args }) {
            rpcCalls++;
            await sleep(rttMs);
            if (functionName === "totalAgents") return BigInt(count);
            if (functionName === "getAgentConfig") return mkConfig(Number(args[0]));
            throw new Error(`Unexpected readContract: ${functionName}`);
        },
        async multicall({ contracts }) {
            rpcCalls++;
            await sleep(rttMs);
            const fn = contracts[0]?.functionName;
            if (failConfigMulticall && fn === "getAgentConfig") {
                throw new Error("Simulated multicall failure");
            }
            return contracts.map((c) => {
                const id = Number(c.args[0]);
                if (c.functionName === "getAgentConfig") return { status: "success", result: mkConfig(id) };
                if (c.functionName === "getAgentStats") return { status: "success", result: [BigInt(id), BigInt(id) * 10n ** 17n, 1700000000n, true] };
                if (c.functionName === "getLastAction") return { status: "success", result: { actionType: id % 5 } };
                if (c.functionName === "getAgentGasStats") return { status: "success", result: [10n ** 17n, 10n ** 16n, true] };
                return { status: "failure" };
            });
        },
    };
}

// Exact pre-overhaul sequential algorithm from git HEAD
async function fetchAllAgentsSequentialBaseline(client, addresses) {
    const total = await client.readContract({
        address: addresses.agentHavenNFT,
        abi: AGENT_HAVEN_NFT_ABI,
        functionName: "totalAgents",
    });
    const count = Number(total);
    if (!count) return [];
    const ids = Array.from({ length: count }, (_, i) => count - i);
    const dataById = new Map(ids.map((id) => [id, {}]));

    try {
        const configCalls = ids.map((id) => ({
            address: addresses.agentHavenNFT,
            abi: AGENT_HAVEN_NFT_ABI,
            functionName: "getAgentConfig",
            args: [BigInt(id)],
        }));
        const configResults = await client.multicall({ contracts: configCalls, allowFailure: true });
        configResults.forEach((r, idx) => {
            if (r.status === "success") dataById.get(ids[idx]).config = r.result;
        });
    } catch {
        for (const id of ids) {
            try {
                dataById.get(id).config = await client.readContract({
                    address: addresses.agentHavenNFT,
                    abi: AGENT_HAVEN_NFT_ABI,
                    functionName: "getAgentConfig",
                    args: [BigInt(id)],
                });
            } catch { /* ignore */ }
        }
    }

    try {
        const relayCalls = ids.flatMap((id) => [
            { address: addresses.baseRelay, abi: BASE_RELAY_ABI, functionName: "getAgentStats", args: [BigInt(id)] },
            { address: addresses.baseRelay, abi: BASE_RELAY_ABI, functionName: "getLastAction", args: [BigInt(id)] },
        ]);
        const relayResults = await client.multicall({ contracts: relayCalls, allowFailure: true });
        ids.forEach((id, i) => {
            if (relayResults[i * 2]?.status === "success") dataById.get(id).relayStats = relayResults[i * 2].result;
            if (relayResults[i * 2 + 1]?.status === "success") dataById.get(id).lastAction = relayResults[i * 2 + 1].result;
        });
    } catch { /* ignore */ }

    try {
        const pmCalls = ids.map((id) => ({
            address: addresses.paymaster,
            abi: PAYMASTER_ABI,
            functionName: "getAgentGasStats",
            args: [BigInt(id)],
        }));
        const pmResults = await client.multicall({ contracts: pmCalls, allowFailure: true });
        pmResults.forEach((r, idx) => {
            if (r.status === "success") dataById.get(ids[idx]).pmStats = r.result;
        });
    } catch { /* ignore */ }

    const agents = [];
    for (const id of ids) {
        const d = dataById.get(id);
        if (!d?.config) continue;
        agents.push(parseAgent(id, d.config, d.relayStats, d.lastAction, d.pmStats));
    }
    return agents;
}

function summarize(samples) {
    const sorted = [...samples].sort((a, b) => a - b);
    const median = sorted[Math.floor(sorted.length / 2)];
    const min = sorted[0];
    const max = sorted[sorted.length - 1];
    return { median, min, max };
}

async function benchScenario(label, runs, opts) {
    const baseTimes = [];
    const optTimes = [];
    for (let i = 0; i < runs; i++) {
        const c1 = makeMockClient(opts);
        const t0 = performance.now();
        const a1 = await fetchAllAgentsSequentialBaseline(c1, TEST_ADDRESSES);
        baseTimes.push(performance.now() - t0);

        const c2 = makeMockClient(opts);
        const t1 = performance.now();
        const a2 = await fetchAllAgentsBatched(c2, TEST_ADDRESSES);
        optTimes.push(performance.now() - t1);

        if (a1.length !== a2.length || a1[0]?.id !== a2[0]?.id) {
            throw new Error(`Result mismatch in ${label}`);
        }
    }
    const b = summarize(baseTimes);
    const o = summarize(optTimes);
    const speedup = b.median / o.median;
    console.log(`\n[${label}] (runs=${runs}, agents=${opts.count}, simulatedRTT=${opts.rttMs}ms)`);
    console.log(`  Baseline : median=${b.median.toFixed(2)}ms (range ${b.min.toFixed(2)}..${b.max.toFixed(2)}ms)`);
    console.log(`  Optimized: median=${o.median.toFixed(2)}ms (range ${o.min.toFixed(2)}..${o.max.toFixed(2)}ms)`);
    console.log(`  Speedup  : ${speedup.toFixed(2)}x`);
}

console.log("=== Kayden Frontend Agent-Fetch Benchmark ===");
await benchScenario("Normal multicall path", 15, { count: 20, rttMs: 15, failConfigMulticall: false });
await benchScenario("Config multicall failure fallback", 10, { count: 12, rttMs: 10, failConfigMulticall: true });
