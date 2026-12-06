const HEX_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const HEX_PRIVATE_KEY_RE = /^0x[0-9a-fA-F]{64}$/;
const ZERO_PRIVATE_KEY_RE = /^0x0{64}$/;
const PLACEHOLDER_ADDRESS_RE = /^0x0{39}[0-9a-fA-F]$|^0x0+$/;

function stripEnvValue(raw: string | undefined): string | null {
    if (!raw) return null;
    const cleaned = raw.trim().replace(/^['"]+|['"]+$/g, "").trim();
    return cleaned.length > 0 ? cleaned : null;
}

export function normalizeAddress(raw: string | undefined): `0x${string}` | null {
    const cleaned = stripEnvValue(raw);
    if (!cleaned || !HEX_ADDRESS_RE.test(cleaned)) return null;
    return cleaned as `0x${string}`;
}

export function cleanAddress(raw: string | undefined, fallback: `0x${string}`): `0x${string}` {
    return normalizeAddress(raw) ?? fallback;
}

export function normalizePrivateKey(raw: string | undefined): `0x${string}` | null {
    const cleaned = stripEnvValue(raw);
    if (!cleaned || !HEX_PRIVATE_KEY_RE.test(cleaned) || ZERO_PRIVATE_KEY_RE.test(cleaned)) {
        return null;
    }
    return cleaned as `0x${string}`;
}

export function isConfiguredAddress(value: string): boolean {
    return HEX_ADDRESS_RE.test(value) && !PLACEHOLDER_ADDRESS_RE.test(value);
}
