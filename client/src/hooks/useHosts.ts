import { useCallback, useEffect, useState } from 'react';
import { HOST_POLL_MS, LOCAL_HOST_ID, activateHost, fetchHosts, persistHost, resolveHostSelection, testSavedHost, wantedHostId } from '../lib/hosts';
import type { HostState, RemoteHost } from '../lib/hosts';

export interface HostsState {
    readonly hosts: RemoteHost[];
    readonly hostId: string;
    readonly states: Readonly<Record<string, HostState>>;
    readonly notice: string | null;
    readonly select: (id: string) => void;
    readonly refresh: () => Promise<void>;
}

// The selected host is applied to the URL base synchronously (before the first render of the
// subtree below), so no socket or fetch ever starts against the wrong host.
function initialHostId(): string {
    const id = wantedHostId(localStorage);
    activateHost(id);
    return id;
}

export function useHosts(): HostsState {
    const [hosts, setHosts] = useState<RemoteHost[]>([]);
    const [hostId, setHostId] = useState(initialHostId);
    const [states, setStates] = useState<Record<string, HostState>>({});
    const [notice, setNotice] = useState<string | null>(null);

    const switchTo = useCallback((id: string) => {
        activateHost(id);
        persistHost(id, localStorage);
        setHostId(id);
    }, []);

    const refresh = useCallback(async () => {
        const list = await fetchHosts();
        if (list === null) {
            return;
        }
        setHosts(list);
        const selection = resolveHostSelection(list, hostId);
        if (selection.fellBackFrom !== null) {
            setNotice(`Host "${selection.fellBackFrom}" was removed — switched back to this machine.`);
            switchTo(LOCAL_HOST_ID);
        }
        const results = await Promise.all(list.map(async (host) => [host.id, (await testSavedHost(host.id)).state] as const));
        setStates(Object.fromEntries(results));
    }, [hostId, switchTo]);

    useEffect(() => {
        void refresh();
        const timer = setInterval(() => void refresh(), HOST_POLL_MS);
        return () => clearInterval(timer);
    }, [refresh]);

    const select = useCallback(
        (id: string) => {
            setNotice(null);
            switchTo(id);
        },
        [switchTo],
    );

    return { hosts, hostId, states, notice, select, refresh };
}
