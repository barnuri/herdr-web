import { hostStateLabel } from '../lib/hosts';
import type { HostState, RemoteHost } from '../lib/hosts';

interface HostUnreachableProps {
    readonly host: RemoteHost;
    readonly state: HostState;
    readonly onRetry: () => void;
    readonly onBack: () => void;
}

const HINT: Readonly<Record<HostState, string>> = {
    checking: 'Checking the host…',
    online: '',
    unauthorized: 'The host requires a token. Remove it and add it again with the token.',
    unreachable: 'Check that herdr-web is running there and that Tailscale is connected.',
    denied: 'This address is outside the allowed ranges (loopback, private, Tailscale).',
};

/** Shown in place of the terminal while a remote host does not answer: a message, never a spinner. */
export function HostUnreachable({ host, state, onRetry, onBack }: HostUnreachableProps) {
    return (
        <div className="host-down-panel" role="alert">
            <h2 className="sheet-title">
                {host.name} is {hostStateLabel(state)}
            </h2>
            <p className="setting-hint">{host.url}</p>
            <p className="setting-hint">{HINT[state]}</p>
            <div className="host-actions">
                <button type="button" className="sheet-btn" onClick={onRetry}>
                    Retry
                </button>
                <button type="button" className="sheet-btn sheet-btn-primary" onClick={onBack}>
                    Back to this machine
                </button>
            </div>
        </div>
    );
}
