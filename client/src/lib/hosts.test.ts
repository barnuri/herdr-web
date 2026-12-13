import { afterEach, describe, expect, it, vi } from 'vitest';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { HostSelector } from '../components/HostSelector';
import { HostsSection } from '../components/HostsSection';
import { HostUnreachable } from '../components/HostUnreachable';
import { BASE, appUrl, localUrl, remoteHostId, rootUrl, setRemoteHost } from './base';
import {
    HOST_STORAGE_KEY,
    activateHost,
    addHost,
    fetchHosts,
    persistHost,
    removeHost,
    resolveHostSelection,
    testDraft,
    testSavedHost,
    validateDraft,
    wantedHostId,
} from './hosts';
import type { RemoteHost } from './hosts';

const PC: RemoteHost = { id: 'pc', name: 'pc', url: 'http://100.124.199.113:7936', added_at: '2026-12-13T00:00:00Z', has_token: false };

const memoryStorage = (initial: Record<string, string> = {}) => {
    const data = new Map(Object.entries(initial));
    return {
        getItem: (key: string) => data.get(key) ?? null,
        setItem: (key: string, value: string) => void data.set(key, value),
        removeItem: (key: string) => void data.delete(key),
        data,
    };
};

const reply = (status: number, body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

afterEach(() => setRemoteHost(null));

describe('base path', () => {
    it('prefixes app and root urls with /remote/<id> only while a host is active, never local ones', () => {
        expect(appUrl('ws')).toBe(`${BASE}ws`);
        activateHost('pc');
        expect(remoteHostId()).toBe('pc');
        expect(appUrl('ws')).toBe(`/remote/pc${BASE}ws`);
        expect(rootUrl('ws/hc')).toBe('/remote/pc/ws/hc');
        expect(localUrl('api/hosts')).toBe(`${BASE}api/hosts`);
        activateHost('local');
        expect(appUrl('ws')).toBe(`${BASE}ws`);
        expect(rootUrl('ws/hc')).toBe('/ws/hc');
    });
});

describe('host choice', () => {
    it('survives a reload through storage and falls back to this machine', () => {
        const storage = memoryStorage();
        expect(wantedHostId(storage)).toBe('local');
        persistHost('pc', storage);
        expect(storage.data.get(HOST_STORAGE_KEY)).toBe('pc');
        expect(wantedHostId(storage)).toBe('pc');
        persistHost('local', storage);
        expect(storage.data.has(HOST_STORAGE_KEY)).toBe(false);
        expect(wantedHostId(memoryStorage({ [HOST_STORAGE_KEY]: '../evil' }))).toBe('local');
    });

    it('drops a host that no longer exists', () => {
        expect(resolveHostSelection([PC], 'pc')).toEqual({ id: 'pc', fellBackFrom: null });
        expect(resolveHostSelection([], 'pc')).toEqual({ id: 'local', fellBackFrom: 'pc' });
        expect(resolveHostSelection([], 'local').fellBackFrom).toBeNull();
    });
});

describe('add host form', () => {
    it('validates name and address before any request', () => {
        expect(validateDraft({ name: '', url: 'http://10.0.0.1', token: '' })).toMatch(/name/);
        expect(validateDraft({ name: 'a', url: 'nope', token: '' })).toMatch(/full address/);
        expect(validateDraft({ name: 'a', url: 'ftp://10.0.0.1', token: '' })).toMatch(/http/);
        expect(validateDraft({ name: 'a', url: 'http://u:p@10.0.0.1', token: '' })).toMatch(/token field/);
        expect(validateDraft({ name: 'pc', url: 'http://100.124.199.113:7936', token: '' })).toBeNull();
    });

    it('posts trimmed fields, omits an empty token, and surfaces server errors', async () => {
        const ok = reply(201, PC);
        expect((await addHost({ name: ' pc ', url: ' http://100.124.199.113:7936 ', token: '' }, ok)).host?.id).toBe('pc');
        expect(JSON.parse((ok as unknown as ReturnType<typeof vi.fn>).mock.calls[0][1].body)).toEqual({ name: 'pc', url: 'http://100.124.199.113:7936' });
        const bad = await addHost({ name: 'x', url: 'http://8.8.8.8', token: 's' }, reply(400, { ok: false, message: 'outside the allowed ranges' }));
        expect(bad).toEqual({ host: null, error: 'outside the allowed ranges' });
    });

    it('tests an unsaved host, and a saved one, and reports an unreachable server as unreachable', async () => {
        expect((await testDraft({ name: '', url: 'http://10.0.0.1', token: 't' }, reply(200, { ok: true, state: 'online', message: 'Connected.' }))).state).toBe('online');
        expect((await testSavedHost('pc', reply(200, { ok: false, state: 'unreachable', message: 'down' }))).message).toBe('down');
        const broken = vi.fn(async () => {
            throw new Error('network');
        }) as unknown as typeof fetch;
        expect((await testSavedHost('pc', broken)).state).toBe('unreachable');
    });

    it('lists and removes hosts', async () => {
        expect(await fetchHosts(reply(200, [PC, { id: '../x' }]))).toEqual([PC]);
        expect(await fetchHosts(reply(500, {}))).toBeNull();
        expect(await removeHost('pc', reply(200, { ok: true }))).toBe(true);
        expect(await removeHost('pc', reply(404, { ok: false }))).toBe(false);
    });

    it('renders name, address and token fields with Test, Add host and Remove', () => {
        const html = renderToStaticMarkup(createElement(HostsSection, { hosts: [PC], states: { pc: 'online' }, onChanged: () => undefined }));
        expect(html).toContain('aria-label="Host name"');
        expect(html).toContain('aria-label="Host address"');
        expect(html).toContain('type="password"');
        expect(html).toContain('>Test<');
        expect(html).toContain('>Add host<');
        expect(html).toContain('aria-label="Remove pc"');
        expect(html).toContain('http://100.124.199.113:7936');
    });
});

describe('host switcher', () => {
    it('renders nothing without hosts', () => {
        expect(renderToStaticMarkup(createElement(HostSelector, { hosts: [], states: {}, value: 'local', onChange: () => undefined }))).toBe('');
    });

    it('lists this machine and each host with a status dot and the selected value', () => {
        const html = renderToStaticMarkup(createElement(HostSelector, { hosts: [PC], states: { pc: 'unreachable' }, value: 'pc', onChange: () => undefined }));
        expect(html).toContain('This machine');
        expect(html).toContain('pc · unreachable');
        expect(html).toContain('host-dot host-unreachable');
        expect(html).toMatch(/<option value="pc" selected/);
    });

    it('shows this machine as online and an unchecked host as checking', () => {
        expect(renderToStaticMarkup(createElement(HostSelector, { hosts: [PC], states: {}, value: 'local', onChange: () => undefined }))).toContain('host-dot host-online');
        expect(renderToStaticMarkup(createElement(HostSelector, { hosts: [PC], states: {}, value: 'pc', onChange: () => undefined }))).toContain('host-dot host-checking');
    });

    it('explains an unreachable host with a message and a way back, never a spinner', () => {
        const html = renderToStaticMarkup(createElement(HostUnreachable, { host: PC, state: 'unreachable', onRetry: () => undefined, onBack: () => undefined }));
        expect(html).toContain('pc is unreachable');
        expect(html).toContain('Back to this machine');
        expect(html).toContain('Retry');
    });
});
