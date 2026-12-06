// Hedera HIP-1215 — Scheduled Transaction & Mirror Node helpers

const HEDERA_MIRROR_REST =
    process.env.NEXT_PUBLIC_HEDERA_MIRROR_REST ||
    "https://testnet.mirrornode.hedera.com";

export interface HederaTransaction {
    transactionId: string;
    type: string;
    result: string;
    consensusTimestamp: string;
    transfers: Array<{ account: string; amount: number }>;
}

export interface ScheduleConfig {
    agentId: number;
    intervalSeconds: number;
    targetContract: string;
    calldata: string;
    memo: string;
}

export function buildScheduleConfig(
    agentId: number,
    intervalSeconds: number = 30,
    relayAddress: string
): ScheduleConfig {
    // Calldata for executeHeartbeat(uint256)
    const selector = "0x7a0ed627";
    const paddedId = agentId.toString(16).padStart(64, "0");
    return {
        agentId,
        intervalSeconds,
        targetContract: relayAddress,
        calldata: selector + paddedId,
        memo: `Kayden heartbeat | Agent #${agentId} | ${intervalSeconds}s interval`,
    };
}

export async function getAccountTransactions(
    accountId: string,
    limit: number = 25
): Promise<HederaTransaction[]> {
    try {
        const response = await fetch(
            `${HEDERA_MIRROR_REST}/api/v1/transactions?account.id=${accountId}&limit=${limit}&order=desc`
        );
        if (!response.ok) return [];
        const data = await response.json();
        return (data.transactions || []).map(
            (tx: Record<string, unknown>) => ({
                transactionId: tx.transaction_id as string,
                type: tx.name as string,
                result: tx.result as string,
                consensusTimestamp: tx.consensus_timestamp as string,
                transfers: (tx.transfers || []) as Array<{
                    account: string;
                    amount: number;
                }>,
            })
        );
    } catch {
        return [];
    }
}
