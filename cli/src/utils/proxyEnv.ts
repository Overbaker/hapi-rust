/**
 * Proxy bypass helpers for HAPI CLI.
 *
 * 1. Loopback proxy bypass:
 * The CLI talks to itself and to local agents over loopback HTTP (hook
 * forwarder -> hook server, control client -> runner, claude -> local MCP
 * server). Bun's fetch AND its node:http implementation honor the
 * HTTP_PROXY/HTTPS_PROXY env vars, so when the user's shell exports a proxy
 * (e.g. Surge/Clash with `HTTP_PROXY=http://127.0.0.1:1080`) without
 * excluding localhost in NO_PROXY, every loopback request is routed through
 * the proxy — which may forward "127.0.0.1" to a remote node where nothing
 * is listening. Symptom: SessionStart hooks never arrive, transcripts never
 * sync, web UI stays empty.
 *
 * 2. Unsupported proxy-scheme bypass for the configured HAPI Hub URL:
 * Neither axios (via follow-redirects) nor Bun's fetch supports non-HTTP(S)
 * proxy schemes such as `socks5://` / `socks5h://`. When the shell exports
 * `HTTP_PROXY=socks5h://...` or `ALL_PROXY=socks5h://...` (common for child
 * agents reaching external LLM APIs) while talking to a non-loopback hub
 * (e.g. a container/LAN address like `http://10.88.0.2:24888`), axios throws
 * `protocol mismatch` and Bun's fetch throws `UnsupportedProxyProtocol`.
 * Excluding the hub host in NO_PROXY when its effective proxy uses an
 * unsupported scheme unblocks CLI↔hub requests without stripping proxy vars
 * needed by child agents and without bypassing valid HTTP/HTTPS proxies.
 */

const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '::1'];

function appendNoProxyHosts(hosts: readonly string[], env: NodeJS.ProcessEnv): void {
    if (hosts.length === 0) {
        return;
    }

    const rawValues = [env.NO_PROXY, env.no_proxy].filter((value): value is string => Boolean(value));
    const entries: string[] = [];
    const present = new Set<string>();

    for (const raw of rawValues) {
        for (const item of raw.split(',')) {
            const entry = item.trim();
            if (!entry) {
                continue;
            }
            const lower = entry.toLowerCase();
            if (lower === '*') {
                return;
            }
            if (!present.has(lower)) {
                entries.push(entry);
                present.add(lower);
            }
        }
    }

    for (const host of hosts) {
        const lower = host.toLowerCase();
        if (!present.has(lower)) {
            entries.push(host);
            present.add(lower);
        }
    }

    const merged = entries.join(',');
    env.NO_PROXY = merged;
    env.no_proxy = merged;
}

function effectiveProxyForProtocol(protocol: 'http:' | 'https:', env: NodeJS.ProcessEnv): string {
    // Match proxy-from-env precedence: lowercase protocol proxy, uppercase protocol proxy,
    // then lowercase/uppercase ALL_PROXY.
    const protoKey = protocol === 'https:' ? 'https_proxy' : 'http_proxy';
    const raw =
        env[protoKey] ||
        env[protoKey.toUpperCase()] ||
        env.all_proxy ||
        env.ALL_PROXY ||
        '';
    return raw.trim();
}

function isUnsupportedHttpProxyUrl(proxyUrl: string): boolean {
    if (!proxyUrl || !proxyUrl.includes('://')) {
        return false;
    }
    try {
        const parsed = new URL(proxyUrl);
        return parsed.protocol !== 'http:' && parsed.protocol !== 'https:';
    } catch {
        return false;
    }
}

/**
 * If `apiUrl` would be routed through a proxy scheme unsupported by axios and
 * Bun's fetch (such as `socks5://` or `socks5h://`), add the hub host to
 * NO_PROXY/no_proxy so CLI↔hub calls connect directly while child agents keep
 * their proxy environment intact.
 */
export function ensureHubProxyBypass(
    apiUrl: string | undefined,
    env: NodeJS.ProcessEnv = process.env
): void {
    const trimmed = apiUrl?.trim();
    if (!trimmed) {
        return;
    }

    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        return;
    }

    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return;
    }

    const proxyUrl = effectiveProxyForProtocol(parsed.protocol, env);
    if (!isUnsupportedHttpProxyUrl(proxyUrl)) {
        return;
    }

    const hostname = parsed.hostname;
    if (!hostname) {
        return;
    }

    // proxy-from-env keeps brackets around IPv6 hosts in NO_PROXY matching,
    // whereas fetch/curl typically expect the unbracketed address.
    const hosts =
        hostname.startsWith('[') && hostname.endsWith(']')
            ? [hostname.slice(1, -1), hostname]
            : [hostname];
    appendNoProxyHosts(hosts, env);
}

export function ensureLoopbackProxyBypass(env: NodeJS.ProcessEnv = process.env): void {
    appendNoProxyHosts(LOOPBACK_HOSTS, env);
    ensureHubProxyBypass(env.HAPI_API_URL, env);
}
