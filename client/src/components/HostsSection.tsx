import { useState } from 'react';
import { addHost, removeHost, testDraft, validateDraft } from '../lib/hosts';
import type { HostDraft, HostState, ProbeResult, RemoteHost } from '../lib/hosts';
import { HostDot, stateOf } from './HostSelector';

interface HostsSectionProps {
    readonly hosts: readonly RemoteHost[];
    readonly states: Readonly<Record<string, HostState>>;
    readonly onChanged: () => void;
}

const EMPTY: HostDraft = { name: '', url: '', token: '' };

export function HostsSection({ hosts, states, onChanged }: HostsSectionProps) {
    const [draft, setDraft] = useState<HostDraft>(EMPTY);
    const [message, setMessage] = useState<{ text: string; ok: boolean } | null>(null);
    const [busy, setBusy] = useState(false);

    const set = (key: keyof HostDraft, value: string) => setDraft((current) => ({ ...current, [key]: value }));

    const run = async (action: () => Promise<void>) => {
        setBusy(true);
        try {
            await action();
        } finally {
            setBusy(false);
        }
    };

    const onTest = () => {
        const invalid = validateDraft({ ...draft, name: draft.name || 'x' });
        if (invalid) {
            setMessage({ text: invalid, ok: false });
            return;
        }
        void run(async () => {
            const result: ProbeResult = await testDraft(draft);
            setMessage({ text: result.message || result.state, ok: result.ok });
        });
    };

    const onAdd = () => {
        const invalid = validateDraft(draft);
        if (invalid) {
            setMessage({ text: invalid, ok: false });
            return;
        }
        void run(async () => {
            const { host, error } = await addHost(draft);
            if (!host) {
                setMessage({ text: error ?? 'Could not add the host.', ok: false });
                return;
            }
            setDraft(EMPTY);
            setMessage({ text: `Added ${host.name}.`, ok: true });
            onChanged();
        });
    };

    const onRemove = (host: RemoteHost) => {
        void run(async () => {
            const removed = await removeHost(host.id);
            setMessage(removed ? { text: `Removed ${host.name}.`, ok: true } : { text: 'Could not remove the host.', ok: false });
            onChanged();
        });
    };

    return (
        <section className="hosts-section" aria-label="Remote hosts">
            <h3 className="hosts-title">remote hosts</h3>
            {hosts.map((host) => (
                <div key={host.id} className="host-row">
                    <HostDot state={stateOf(states, host.id)} />
                    <span className="setting-copy">
                        <span className="setting-label">{host.name}</span>
                        <span className="setting-hint">{host.url}</span>
                    </span>
                    <button type="button" className="host-btn" disabled={busy} aria-label={`Remove ${host.name}`} onClick={() => onRemove(host)}>
                        Remove
                    </button>
                </div>
            ))}
            <div className="host-form">
                <input className="host-input" aria-label="Host name" placeholder="Name (pc)" value={draft.name} autoCapitalize="off" onChange={(e) => set('name', e.target.value)} />
                <input className="host-input" aria-label="Host address" placeholder="http://100.x.y.z:7936" value={draft.url} inputMode="url" autoCapitalize="off" autoCorrect="off" onChange={(e) => set('url', e.target.value)} />
                <input className="host-input" aria-label="Host token" placeholder="Token (optional)" type="password" autoComplete="off" value={draft.token} onChange={(e) => set('token', e.target.value)} />
                <div className="host-actions">
                    <button type="button" className="host-btn" disabled={busy} onClick={onTest}>
                        Test
                    </button>
                    <button type="button" className="host-btn host-btn-primary" disabled={busy} onClick={onAdd}>
                        Add host
                    </button>
                </div>
                {message && (
                    <p className={message.ok ? 'host-message host-message-ok' : 'host-message host-message-bad'} role="status">
                        {message.text}
                    </p>
                )}
            </div>
        </section>
    );
}
