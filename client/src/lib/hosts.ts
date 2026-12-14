import { localUrl, setRemoteHost } from './base';

export const LOCAL_HOST_ID = 'local';
export const HOST_STORAGE_KEY = 'herdr-web:host';
export const HOST_POLL_MS = 10000;

export type HostState = 'checking' | 'online' | 'unauthorized' | 'unreachable' | 'denied';

export interface RemoteHost {
    readonly id: string;
    readonly name: string;
    readonly url: string;
    readonly added_at: string;
    readonly has_token: boolean;
}

export interface ProbeResult {
    readonly ok: boolean;
    readonly state: HostState;
    readonly message: string;
}

export interface HostDraft {
    readonly name: string;
    readonly url: string;
    readonly token: string;
}

const HOST_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export function isValidHostId(value: unknown): value is string {
    return typeof value === 'string' && HOST_ID_PATTERN.test(value);
}

export function wantedHostId(storage: Pick<Storage, 'getItem'>): string {
    try {
        const stored = storage.getItem(HOST_STORAGE_KEY);
        if (isValidHostId(stored)) {
            return stored;
        }
    } catch {
        // storage can be blocked; this machine is always safe
    }
    return LOCAL_HOST_ID;
}

export function persistHost(hostId: string, storage: Pick<Storage, 'setItem' | 'removeItem'>): void {
    try {
        if (hostId === LOCAL_HOST_ID) {
            storage.removeItem(HOST_STORAGE_KEY);
        } else {
            storage.setItem(HOST_STORAGE_KEY, hostId);
        }
    } catch {
        // best effort
    }
}

/** Points every client URL at the host (or back at this machine). Call before any socket opens. */
export function activateHost(hostId: string): void {
    setRemoteHost(hostId === LOCAL_HOST_ID ? null : hostId);
}

/** A saved host that was removed elsewhere falls back to this machine; the id is returned for the notice. */
export function resolveHostSelection(hosts: readonly RemoteHost[], wanted: string): { id: string; fellBackFrom: string | null } {
    if (wanted === LOCAL_HOST_ID || hosts.some((host) => host.id === wanted)) {
        return { id: wanted, fellBackFrom: null };
    }
    return { id: LOCAL_HOST_ID, fellBackFrom: wanted };
}

const STATE_LABEL: Readonly<Record<HostState, string>> = {
    checking: 'checking',
    online: 'online',
    unauthorized: 'needs token',
    unreachable: 'unreachable',
    denied: 'not allowed',
};

export function hostStateLabel(state: HostState): string {
    return STATE_LABEL[state];
}

export function validateDraft(draft: HostDraft): string | null {
    if (draft.name.trim() === '' || draft.name.trim().length > 40) {
        return 'Give the host a name (up to 40 characters).';
    }
    let parsed: URL;
    try {
        parsed = new URL(draft.url.trim());
    } catch {
        return 'Enter a full address such as http://100.64.0.1:7936.';
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return 'The address must start with http:// or https://.';
    }
    if (parsed.username || parsed.password) {
        return 'Put the token in the token field, not in the address.';
    }
    return null;
}

async function readJson<T>(response: Response): Promise<T | null> {
    try {
        return (await response.json()) as T;
    } catch {
        return null;
    }
}

function jsonInit(method: string, body?: unknown): RequestInit {
    return body === undefined
        ? { method, cache: 'no-store' }
        : { method, cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) };
}

export async function fetchHosts(fetcher: typeof fetch = fetch): Promise<RemoteHost[] | null> {
    try {
        const response = await fetcher(localUrl('api/hosts'), { cache: 'no-store' });
        if (!response.ok) {
            return null;
        }
        const body = await readJson<unknown>(response);
        return Array.isArray(body) ? body.filter((entry): entry is RemoteHost => typeof entry === 'object' && entry !== null && isValidHostId((entry as RemoteHost).id)) : null;
    } catch {
        return null;
    }
}

export async function addHost(draft: HostDraft, fetcher: typeof fetch = fetch): Promise<{ host: RemoteHost | null; error: string | null }> {
    try {
        const token = draft.token.trim();
        const response = await fetcher(localUrl('api/hosts'), jsonInit('POST', { name: draft.name.trim(), url: draft.url.trim(), ...(token ? { token } : {}) }));
        const body = await readJson<RemoteHost & { message?: string }>(response);
        if (response.ok && body && isValidHostId(body.id)) {
            return { host: body, error: null };
        }
        return { host: null, error: body?.message ?? 'Could not add the host.' };
    } catch {
        return { host: null, error: 'Could not reach this machine\'s server.' };
    }
}

export async function removeHost(id: string, fetcher: typeof fetch = fetch): Promise<boolean> {
    try {
        return (await fetcher(localUrl(`api/hosts/${id}`), jsonInit('DELETE'))).ok;
    } catch {
        return false;
    }
}

const FAILED_PROBE: ProbeResult = { ok: false, state: 'unreachable', message: 'Could not run the check.' };

async function probe(url: string, init: RequestInit, fetcher: typeof fetch): Promise<ProbeResult> {
    try {
        const response = await fetcher(url, init);
        const body = await readJson<Partial<ProbeResult> & { message?: string }>(response);
        if (body && typeof body.state === 'string') {
            return { ok: body.ok === true, state: body.state, message: body.message ?? '' };
        }
        return { ...FAILED_PROBE, message: body?.message ?? FAILED_PROBE.message };
    } catch {
        return FAILED_PROBE;
    }
}

export function testSavedHost(id: string, fetcher: typeof fetch = fetch): Promise<ProbeResult> {
    return probe(localUrl(`api/hosts/${id}/test`), jsonInit('POST'), fetcher);
}

export function testDraft(draft: HostDraft, fetcher: typeof fetch = fetch): Promise<ProbeResult> {
    const token = draft.token.trim();
    return probe(localUrl('api/hosts/test'), jsonInit('POST', { url: draft.url.trim(), ...(token ? { token } : {}) }), fetcher);
}
