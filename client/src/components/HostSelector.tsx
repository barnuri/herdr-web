import { LOCAL_HOST_ID, hostStateLabel } from '../lib/hosts';
import type { HostState, RemoteHost } from '../lib/hosts';

interface HostSelectorProps {
    readonly hosts: readonly RemoteHost[];
    readonly states: Readonly<Record<string, HostState>>;
    readonly value: string;
    readonly onChange: (id: string) => void;
}

export function stateOf(states: Readonly<Record<string, HostState>>, id: string): HostState {
    return id === LOCAL_HOST_ID ? 'online' : states[id] ?? 'checking';
}

export function HostDot({ state }: { readonly state: HostState }) {
    return <span className={`host-dot host-${state}`} role="img" aria-label={hostStateLabel(state)} title={hostStateLabel(state)} />;
}

/** Renders nothing until at least one remote host is saved (Settings has the Add host form). */
export function HostSelector({ hosts, states, value, onChange }: HostSelectorProps) {
    if (hosts.length === 0) {
        return null;
    }
    return (
        <label className="env-select host-select">
            <HostDot state={stateOf(states, value)} />
            <span className="env-select-caption">host</span>
            <select className="env-select-input" aria-label="Host" title="Which machine's herdr to show" value={value} onChange={(event) => onChange(event.target.value)}>
                <option value={LOCAL_HOST_ID}>This machine</option>
                {hosts.map((host) => (
                    <option key={host.id} value={host.id}>
                        {host.name} · {hostStateLabel(stateOf(states, host.id))}
                    </option>
                ))}
            </select>
        </label>
    );
}
