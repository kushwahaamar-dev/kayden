import { createPublicClient, http } from "viem";
import { baseSepolia } from "viem/chains";
import { ACTION_TYPE_LABELS, AGENT_HAVEN_NFT_ABI, BASE_RELAY_ABI, CONTRACTS, PAYMASTER_ABI } from "./contracts";
import { isConfiguredAddress } from "./env";

const RPC = process.env.NEXT_PUBLIC_BASE_SEPOLIA_RPC || "https://sepolia.base.org";

function createClient() {
    return createPublicClient({
        chain: baseSepolia,
        transport: http(RPC),
        batch: { multicall: true },
    });
}

let cachedClient: ReturnType<typeof createClient> | undefined;

export function getBaseSepoliaClient(): ReturnType<typeof createClient> {
    if (!cachedClient) {
        cachedClient = createClient();
    }
    return cachedClient;
}

export interface AgentData {
    id: number;
    name: string;
    strategyHash: string;
    heartbeatInterval: number;
    boundAccount: string;
    totalEarnings: number;
    totalActions: number;
    active: boolean;
    nextHeartbeat: number;
    lastActionType: string;
    paymasterDeposit: number;
    verified: boolean;
    earningsHistory: { amount: number }[];
}

export interface BatchReadClient {
    readContract: (params: any) => Promise<any>;
    multicall: (params: any) => Promise<any[]>;
}

export function buildEarningsHistory(baseEarnings: number, totalActions: number, points = 24): { amount: number }[] {
    if (baseEarnings <= 0 || totalActions <= 0) return [];
    const perAction = baseEarnings / totalActions;
    const filled = Math.min(totalActions, points);
    const history: { amount: number }[] = new Array(filled);
    for (let i = 0; i < filled; i++) {
        history[i] = { amount: +((i + 1) * perAction).toFixed(4) };
    }
    return history;
}

export function parseAgent(id: number, config: any, relayStats: any, lastAction: any, pmStats: any): AgentData {
    let totalActions = 0;
    let totalEarnings = 0;
    let nextBeat = 0;
    let relayActive = false;
    let lastActionType = 0;
    let paymasterDeposit = 0;
    let verified = false;

    if (relayStats) {
        try {
            totalActions = Number(relayStats[0]);
            totalEarnings = Number(relayStats[1]) / 1e18;
            nextBeat = Number(relayStats[2]);
            relayActive = Boolean(relayStats[3]);
        } catch { /* partial decode */ }
    }
    if (lastAction) {
        try { lastActionType = Number(lastAction.actionType); } catch { /* ignore */ }
    }
    if (pmStats) {
        try {
            paymasterDeposit = Number(pmStats[0]) / 1e18;
            verified = Boolean(pmStats[2]);
        } catch { /* ignore */ }
    }

    return {
        id,
        name: config?.name || `Agent #${id}`,
        strategyHash: config?.strategyHash || "unknown",
        heartbeatInterval: Number(config?.heartbeatInterval) || 30,
        boundAccount: config?.boundAccount || "0x0000000000000000000000000000000000000000",
        totalEarnings,
        totalActions,
        active: Boolean(config?.active) || relayActive,
        nextHeartbeat: nextBeat,
        lastActionType: ACTION_TYPE_LABELS[lastActionType] || "Supply",
        paymasterDeposit,
        verified,
        earningsHistory: buildEarningsHistory(totalEarnings, totalActions),
    };
}

export async function fetchAllAgentsBatched(
    client: BatchReadClient,
    addresses: {
        agentHavenNFT: `0x${string}`;
        baseRelay: `0x${string}`;
        paymaster: `0x${string}`;
    } = CONTRACTS
): Promise<AgentData[]> {
    const total = await client.readContract({
        address: addresses.agentHavenNFT,
        abi: AGENT_HAVEN_NFT_ABI,
        functionName: "totalAgents",
    });

    const count = Number(total);
    if (!count) return [];

    // Show newest agents first so freshly minted agents are visible immediately.
    const ids = Array.from({ length: count }, (_, i) => count - i);
    const hasRelay = isConfiguredAddress(addresses.baseRelay);
    const hasPM = isConfiguredAddress(addresses.paymaster);

    const configs = new Array<any>(count);
    const relayStats = new Array<any>(count);
    const lastActions = new Array<any>(count);
    const pmStats = new Array<any>(count);

    const configPromise = (async () => {
        const configCalls = ids.map((id) => ({
            address: addresses.agentHavenNFT,
            abi: AGENT_HAVEN_NFT_ABI,
            functionName: "getAgentConfig" as const,
            args: [BigInt(id)],
        }));
        try {
            const results = await client.multicall({ contracts: configCalls, allowFailure: true });
            for (let i = 0; i < count; i++) {
                if (results[i]?.status === "success") configs[i] = results[i].result;
            }
        } catch {
            // Parallel fallback when multicall fails so agents still load without O(N) sequential latency.
            const settled = await Promise.allSettled(
                ids.map((id) =>
                    client.readContract({
                        address: addresses.agentHavenNFT,
                        abi: AGENT_HAVEN_NFT_ABI,
                        functionName: "getAgentConfig",
                        args: [BigInt(id)],
                    })
                )
            );
            for (let i = 0; i < count; i++) {
                if (settled[i].status === "fulfilled") {
                    configs[i] = (settled[i] as PromiseFulfilledResult<any>).value;
                }
            }
        }
    })();

    const relayPromise = hasRelay
        ? (async () => {
              const relayCalls = ids.flatMap((id) => [
                  { address: addresses.baseRelay, abi: BASE_RELAY_ABI, functionName: "getAgentStats" as const, args: [BigInt(id)] },
                  { address: addresses.baseRelay, abi: BASE_RELAY_ABI, functionName: "getLastAction" as const, args: [BigInt(id)] },
              ]);
              try {
                  const results = await client.multicall({ contracts: relayCalls, allowFailure: true });
                  for (let i = 0; i < count; i++) {
                      const statsR = results[i * 2];
                      const actionR = results[i * 2 + 1];
                      if (statsR?.status === "success") relayStats[i] = statsR.result;
                      if (actionR?.status === "success") lastActions[i] = actionR.result;
                  }
              } catch { /* keep zero defaults */ }
          })()
        : Promise.resolve();

    const pmPromise = hasPM
        ? (async () => {
              const pmCalls = ids.map((id) => ({
                  address: addresses.paymaster,
                  abi: PAYMASTER_ABI,
                  functionName: "getAgentGasStats" as const,
                  args: [BigInt(id)],
              }));
              try {
                  const results = await client.multicall({ contracts: pmCalls, allowFailure: true });
                  for (let i = 0; i < count; i++) {
                      if (results[i]?.status === "success") pmStats[i] = results[i].result;
                  }
              } catch { /* keep zero defaults */ }
          })()
        : Promise.resolve();

    await Promise.all([configPromise, relayPromise, pmPromise]);

    const agents: AgentData[] = [];
    for (let i = 0; i < count; i++) {
        if (!configs[i]) continue;
        agents.push(parseAgent(ids[i], configs[i], relayStats[i], lastActions[i], pmStats[i]));
    }
    return agents;
}
