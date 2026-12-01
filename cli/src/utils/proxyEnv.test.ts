import { describe, expect, it } from 'vitest';
import { ensureHubProxyBypass, ensureLoopbackProxyBypass } from './proxyEnv';

describe('ensureLoopbackProxyBypass', () => {
    it('adds loopback hosts when NO_PROXY is unset', () => {
        const env: NodeJS.ProcessEnv = {};
        ensureLoopbackProxyBypass(env);
        expect(env.NO_PROXY).toBe('localhost,127.0.0.1,::1');
        expect(env.no_proxy).toBe('localhost,127.0.0.1,::1');
    });

    it('preserves existing entries and appends missing loopback hosts', () => {
        const env: NodeJS.ProcessEnv = { NO_PROXY: 'npmjs.org' };
        ensureLoopbackProxyBypass(env);
        expect(env.NO_PROXY).toBe('npmjs.org,localhost,127.0.0.1,::1');
    });

    it('does not duplicate already-present hosts', () => {
        const env: NodeJS.ProcessEnv = { NO_PROXY: 'LOCALHOST, 127.0.0.1' };
        ensureLoopbackProxyBypass(env);
        expect(env.NO_PROXY).toBe('LOCALHOST,127.0.0.1,::1');
    });

    it('reads lowercase no_proxy when NO_PROXY is unset', () => {
        const env: NodeJS.ProcessEnv = { no_proxy: 'example.com,localhost,127.0.0.1,::1' };
        ensureLoopbackProxyBypass(env);
        expect(env.NO_PROXY).toBe('example.com,localhost,127.0.0.1,::1');
    });

    it('leaves a wildcard NO_PROXY untouched', () => {
        const env: NodeJS.ProcessEnv = { NO_PROXY: '*' };
        ensureLoopbackProxyBypass(env);
        expect(env.NO_PROXY).toBe('*');
        expect(env.no_proxy).toBeUndefined();
    });

    it('bypasses HAPI_API_URL host when HTTP_PROXY uses an unsupported socks scheme', () => {
        const env: NodeJS.ProcessEnv = {
            HTTP_PROXY: 'socks5h://127.0.0.1:18080',
            HTTPS_PROXY: 'socks5h://127.0.0.1:18080',
            HAPI_API_URL: 'http://10.88.0.2:24888',
            NO_PROXY: 'localhost,127.0.0.1,::1'
        };
        ensureLoopbackProxyBypass(env);
        expect(env.NO_PROXY).toBe('localhost,127.0.0.1,::1,10.88.0.2');
        expect(env.no_proxy).toBe('localhost,127.0.0.1,::1,10.88.0.2');
        // Child agents still need the SOCKS proxy for outbound API traffic.
        expect(env.HTTP_PROXY).toBe('socks5h://127.0.0.1:18080');
        expect(env.HTTPS_PROXY).toBe('socks5h://127.0.0.1:18080');
    });

    it('preserves valid HTTP proxies for non-loopback HAPI_API_URL', () => {
        const env: NodeJS.ProcessEnv = {
            HTTP_PROXY: 'http://127.0.0.1:8080',
            HAPI_API_URL: 'http://10.88.0.2:24888'
        };
        ensureLoopbackProxyBypass(env);
        expect(env.NO_PROXY).toBe('localhost,127.0.0.1,::1');
    });
});

describe('ensureHubProxyBypass', () => {
    it('adds hub host when ALL_PROXY uses socks5', () => {
        const env: NodeJS.ProcessEnv = {
            ALL_PROXY: 'socks5://127.0.0.1:1080'
        };
        ensureHubProxyBypass('http://10.88.0.2:24888', env);
        expect(env.NO_PROXY).toBe('10.88.0.2');
        expect(env.no_proxy).toBe('10.88.0.2');
    });

    it('checks HTTPS_PROXY for https hub URLs and respects valid HTTPS proxies', () => {
        const socksEnv: NodeJS.ProcessEnv = {
            HTTP_PROXY: 'http://127.0.0.1:8080',
            HTTPS_PROXY: 'socks5h://127.0.0.1:18080'
        };
        ensureHubProxyBypass('https://hub.internal:8443', socksEnv);
        expect(socksEnv.NO_PROXY).toBe('hub.internal');

        const httpProxyEnv: NodeJS.ProcessEnv = {
            HTTP_PROXY: 'socks5h://127.0.0.1:18080',
            HTTPS_PROXY: 'http://127.0.0.1:8080'
        };
        ensureHubProxyBypass('https://hub.internal:8443', httpProxyEnv);
        expect(httpProxyEnv.NO_PROXY).toBeUndefined();
    });

    it('treats schemeless proxy values as supported HTTP(S) proxies', () => {
        const env: NodeJS.ProcessEnv = {
            HTTP_PROXY: '127.0.0.1:8080'
        };
        ensureHubProxyBypass('http://10.88.0.2:24888', env);
        expect(env.NO_PROXY).toBeUndefined();
    });

    it('adds both unbracketed and bracketed IPv6 host entries for socks proxies', () => {
        const env: NodeJS.ProcessEnv = {
            HTTP_PROXY: 'socks5h://127.0.0.1:18080'
        };
        ensureHubProxyBypass('http://[fd00::1]:24888', env);
        expect(env.NO_PROXY).toBe('fd00::1,[fd00::1]');
        expect(env.no_proxy).toBe('fd00::1,[fd00::1]');
    });

    it('ignores missing or malformed URLs safely', () => {
        const env: NodeJS.ProcessEnv = { HTTP_PROXY: 'socks5h://127.0.0.1:18080' };
        ensureHubProxyBypass(undefined, env);
        ensureHubProxyBypass('not-a-url', env);
        ensureHubProxyBypass('ws://10.88.0.2:24888', env);
        expect(env.NO_PROXY).toBeUndefined();
    });
});
