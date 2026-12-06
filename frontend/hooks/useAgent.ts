"use client";

import { useState, useEffect, useCallback } from "react";
import { ACTION_TYPE_LABELS, AGENT_HAVEN_NFT_ABI, BASE_RELAY_ABI, CONTRACTS, PAYMASTER_ABI } from "@/lib/contracts";
import { isConfiguredAddress } from "@/lib/env";
import { fetchAllAgentsBatched, getBaseSepoliaClient, parseAgent, type AgentData } from "@/lib/agentFetcher";

export type { AgentData };

export function useAgent(agentId?: number) {
    const [agent, setAgent] = useState<AgentData | null>(null);
    const [loading, setLoading] = useState(true);

    const fetchAgent = useCallback(async () => {
        if (!agentId || !isConfiguredAddress(CONTRACTS.agentHavenNFT)) {
            setAgent(null);
            setLoading(false);
            return;
        }

        try {
            const client = getBaseSepoliaClient();
            const hasRelay = isConfiguredAddress(CONTRACTS.baseRelay);
            const hasPM = isConfiguredAddress(CONTRACTS.paymaster);

            const calls: any[] = [
                { address: CONTRACTS.agentHavenNFT, abi: AGENT_HAVEN_NFT_ABI, functionName: "getAgentConfig", args: [BigInt(agentId)] },
            ];
            if (hasRelay) {
                calls.push({ address: CONTRACTS.baseRelay, abi: BASE_RELAY_ABI, functionName: "getAgentStats", args: [BigInt(agentId)] });
                calls.push({ address: CONTRACTS.baseRelay, abi: BASE_RELAY_ABI, functionName: "getLastAction", args: [BigInt(agentId)] });
            }
            if (hasPM) {
                calls.push({ address: CONTRACTS.paymaster, abi: PAYMASTER_ABI, functionName: "getAgentGasStats", args: [BigInt(agentId)] });
            }

            const results = await client.multicall({ contracts: calls, allowFailure: true });

            let idx = 0;
            const config = results[idx++]?.status === "success" ? results[idx - 1].result : null;
            const relayStats = hasRelay && results[idx]?.status === "success" ? results[idx++].result : (hasRelay && idx++, null);
            const lastAction = hasRelay && results[idx]?.status === "success" ? results[idx++].result : (hasRelay && idx++, null);
            const pmStats = hasPM && results[idx]?.status === "success" ? results[idx].result : null;

            if (!config) { setAgent(null); return; }
            setAgent(parseAgent(agentId, config, relayStats, lastAction, pmStats));
        } catch {
            setAgent(null);
        } finally {
            setLoading(false);
        }
    }, [agentId]);

    useEffect(() => {
        fetchAgent();
        const interval = setInterval(fetchAgent, 30000);
        return () => clearInterval(interval);
    }, [fetchAgent]);

    return { agent, loading, refetch: fetchAgent };
}

export function useAllAgents() {
    const [agents, setAgents] = useState<AgentData[]>([]);
    const [loading, setLoading] = useState(true);

    useEffect(() => {
        async function fetchAll() {
            if (!isConfiguredAddress(CONTRACTS.agentHavenNFT)) {
                setAgents([]);
                setLoading(false);
                return;
            }

            try {
                const loaded = await fetchAllAgentsBatched(getBaseSepoliaClient());
                setAgents(loaded);
            } catch { /* silent */ } finally {
                setLoading(false);
            }
        }

        fetchAll();
        const interval = setInterval(fetchAll, 30000);
        return () => clearInterval(interval);
    }, []);

    const stats = {
        totalAgents: agents.length,
        activeAgents: agents.filter((a) => a.active).length,
        totalEarnings: agents.reduce((sum, a) => sum + a.totalEarnings, 0),
        totalActions: agents.reduce((sum, a) => sum + a.totalActions, 0),
    };

    return { agents, loading, stats };
}

export { ACTION_TYPE_LABELS };
