import { useEffect, useState } from 'react';
import { Composer } from './components/Composer';
import { SettingsSheet } from './components/SettingsSheet';
import { ToastHost } from './components/ToastHost';
import { TopBar } from './components/TopBar';
import { XTermView } from './components/XTermView';
import { NotificationHelp } from './components/NotificationHelp';
import { insecureContextHelp, notificationSettingsHelp, untrustedCertHelp, webviewHelp } from './lib/notifications';
import { ALL_CHANGES_STORAGE_KEY, TOASTS_STORAGE_KEY, loadStoredSettings, shouldAnnounce } from './lib/notification-settings';
import type { NotificationSettings } from './lib/notification-settings';
import { copyText } from './lib/clipboard';
import { quoteShellPath, uploadImage, validateImageFile } from './lib/terminal-image';
import type { NotificationSettingsHelp } from './lib/notifications';
import { useEnvs } from './hooks/useEnvs';
import { useHosts } from './hooks/useHosts';
import type { HostsState } from './hooks/useHosts';
import { HostUnreachable } from './components/HostUnreachable';
import { stateOf } from './components/HostSelector';
import { LOCAL_HOST_ID } from './lib/hosts';
import { useHerdrSocket } from './hooks/useHerdrSocket';
import { useNotifications } from './hooks/useNotifications';
import { useClientBidi } from './hooks/useClientBidi';
import { useReloadOnNewBuild } from './hooks/useReloadOnNewBuild';
import { useViewportHeight } from './hooks/useViewportHeight';
import type { Notice } from './components/ToastHost';
import type { NotificationToggleResult } from './hooks/useNotifications';
import type { ArmedModifier } from './lib/modifier-keys';
import { localUrl } from './lib/base';
import { DesktopBar, DesktopList } from './components/DesktopList';
import { useHcSocket } from './hooks/useHcSocket';
import { loadView, VIEW_STORAGE_KEY } from './lib/desktop';
import type { AppView, DesktopTerminal } from './lib/desktop';

const TOGGLE_NOTICES: Readonly<Record<NotificationToggleResult, Notice['text']>> = {
    'enabled-push': 'Push notifications on — delivered by the browser even when this page is closed',
    'enabled-local': 'Notifications on while this page is open (push unavailable in this browser)',
    'enabled-local-untrusted': 'Notifications on while this page is open — background push needs a trusted certificate',
    disabled: 'Notifications off',
    unsupported: 'Notifications need HTTPS (or localhost) — open via Tailscale/HTTPS to enable',
    denied: 'Notification permission denied — allow it in browser site settings',
};

let nextNoticeId = 0;

const HAS_COARSE_POINTER = window.matchMedia('(pointer: coarse)').matches;
const KEYBOARD_STORAGE_KEY = 'herdr-web:keyboard-enabled';

function initialKeyboardEnabled(): boolean {
    const stored = localStorage.getItem(KEYBOARD_STORAGE_KEY);
    if (stored === 'true' || stored === 'false') {
        return stored === 'true';
    }
    return !HAS_COARSE_POINTER;
}

// Everything below the host switch is keyed by the host id: swapping hosts remounts it, so
// spaces, tabs, terminals, the desktop list and notifications all start fresh on the new host.
export function App() {
    useViewportHeight();
    const hostsState = useHosts();
    return <HostApp key={hostsState.hostId} hostsState={hostsState} />;
}

function HostApp({ hostsState }: { readonly hostsState: HostsState }) {
    const { hosts, hostId, states: hostStates, notice: hostNotice, select: selectHost, refresh: refreshHosts } = hostsState;
    const remoteHost = hosts.find((host) => host.id === hostId) ?? null;
    const isRemote = hostId !== LOCAL_HOST_ID;
    const { ready: envsReady, envs, envId, notice: envNotice, select: selectEnv } = useEnvs(isRemote);
    const { connected, status, panes, lastEvent, lastError, send, subscribeTerminal } = useHerdrSocket(envId, envsReady);
    useReloadOnNewBuild(connected);
    const [view, setView] = useState<AppView>(loadView);
    const desktop = view === 'desktop';
    const hc = useHcSocket(desktop);
    // input from the bars goes to whichever terminal is on screen
    const activeSend = desktop ? hc.send : send;
    const activeConnected = desktop ? hc.connected && hc.attached !== null : connected;
    const clientBidi = useClientBidi(desktop);
    const [stored, setStored] = useState(loadStoredSettings);
    const { enabled: notificationsEnabled, toggle: toggleNotifications, notifyForEvent } = useNotifications(stored.allChanges);
    const [notice, setNotice] = useState<Notice | null>(null);
    const [keyboardEnabled, setKeyboardEnabled] = useState(initialKeyboardEnabled);
    const [armedModifier, setArmedModifier] = useState<ArmedModifier | null>(null);
    const [resizeArmed, setResizeArmed] = useState(false);
    const [uploadingImage, setUploadingImage] = useState(false);
    const [settingsOpen, setSettingsOpen] = useState(false);
    // text herdr copied that the browser refused to write without a tap (plain http)
    const [pendingCopy, setPendingCopy] = useState<string | null>(null);

    useEffect(() => {
        localStorage.setItem(VIEW_STORAGE_KEY, view);
    }, [view]);

    useEffect(() => {
        if (hc.lastError) {
            showNotice(hc.lastError, 'warn');
        }
        // showNotice only sets state
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [hc.lastError]);

    useEffect(() => {
        localStorage.setItem(KEYBOARD_STORAGE_KEY, String(keyboardEnabled));
    }, [keyboardEnabled]);

    useEffect(() => {
        localStorage.setItem(TOASTS_STORAGE_KEY, String(stored.toasts));
        localStorage.setItem(ALL_CHANGES_STORAGE_KEY, String(stored.allChanges));
    }, [stored]);
    const [help, setHelp] = useState<NotificationSettingsHelp | null>(null);

    // a remote host that neither answers the status check nor holds a live socket
    const hostState = stateOf(hostStates, hostId);
    const showUnreachable = isRemote && hostState !== 'online' && !connected && !(desktop && hc.connected);

    const settings: NotificationSettings = { ...stored, device: notificationsEnabled };
    // one filter for both channels, so the sheet's wording matches what actually arrives
    const announced = lastEvent && shouldAnnounce(lastEvent, stored) ? lastEvent : null;

    useEffect(() => {
        if (!announced || !notificationsEnabled) {
            return;
        }
        void notifyForEvent(announced);
    }, [announced, notificationsEnabled, notifyForEvent]);

    const showNotice = (text: string, tone: 'info' | 'warn' = 'info') => {
        nextNoticeId += 1;
        setNotice({ id: nextNoticeId, text, tone });
    };

    useEffect(() => {
        if (hostNotice) {
            showNotice(hostNotice, 'warn');
        }
        // showNotice only sets state
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [hostNotice]);

    useEffect(() => {
        if (envNotice) {
            showNotice(envNotice, 'warn');
        }
        // showNotice only sets state
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [envNotice]);

    // Plain http only allows a clipboard write inside a tap, so the waiting copy is written by
    // the user's next tap anywhere on the page instead of requiring a tap on the Copy button.
    useEffect(() => {
        if (pendingCopy === null) {
            return undefined;
        }
        const text = pendingCopy;
        const onTap = () => {
            void copyText(text).then((copied) => {
                if (copied) {
                    setPendingCopy((current) => (current === text ? null : current));
                    showNotice('Copied');
                }
            });
        };
        document.addEventListener('touchend', onTap, true);
        document.addEventListener('click', onTap, true);
        return () => {
            document.removeEventListener('touchend', onTap, true);
            document.removeEventListener('click', onTap, true);
        };
        // showNotice only sets state, so the listener does not need to be re-bound when it changes
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [pendingCopy]);

    const onCopyText = async (text: string) => {
        if (await copyText(text)) {
            setPendingCopy(null);
            showNotice('Copied');
            return;
        }
        setPendingCopy(text);
    };

    // An agent reads an image from disk, so the file is uploaded into the focused pane's
    // own folder and its path is typed into the pane for the user to prompt around.
    const onImageFiles = async (files: File[]) => {
        if (uploadingImage) {
            showNotice('Still uploading the previous image', 'info');
            return;
        }

        const accepted: File[] = [];
        for (const file of files) {
            const rejection = validateImageFile(file);
            if (rejection) {
                showNotice(rejection, 'warn');
                continue;
            }
            accepted.push(file);
        }
        if (accepted.length === 0) {
            return;
        }

        setUploadingImage(true);
        let uploaded = 0;
        try {
            for (const file of accepted) {
                try {
                    const savedPath = await uploadImage(file, envId);
                    activeSend({ type: 'input', data: `${quoteShellPath(savedPath)} ` });
                    uploaded += 1;
                } catch (error) {
                    showNotice(error instanceof Error ? error.message : 'Upload failed', 'warn');
                }
            }
        } finally {
            setUploadingImage(false);
        }

        if (uploaded > 0) {
            showNotice(uploaded === 1 ? 'Image path added to the pane' : `${uploaded} image paths added to the pane`);
        }
    };

    const onKillTerminal = (terminal: Pick<DesktopTerminal, 'address' | 'title'>) => {
        if (window.confirm(`Close terminal ${terminal.title} (${terminal.address})? Its program is ended.`)) {
            hc.kill(terminal.address);
        }
    };

    const onToggleNotifications = async () => {
        const result = await toggleNotifications();
        if (result === 'denied') {
            setHelp(notificationSettingsHelp(navigator.userAgent));
            return;
        }
        if (result === 'enabled-local-untrusted') {
            setHelp(untrustedCertHelp(navigator.userAgent));
            return;
        }
        if (result === 'unsupported') {
            // on Android, a secure context without the Notification API is an in-app WebView
            // (the Android shell), not a plain-HTTP problem: point at Chrome. Not iOS: Safari
            // lacks the API outside a home-screen install, and Chrome there lacks it too
            if (window.isSecureContext && /Android/i.test(navigator.userAgent)) {
                setHelp(webviewHelp(window.location.href));
                return;
            }
            let httpsUrl: string | null = null;
            try {
                const meta = (await (await fetch(localUrl('meta'))).json()) as { https: boolean; httpsPort: number };
                if (meta.https) {
                    httpsUrl = `https://${window.location.hostname}:${meta.httpsPort}/`;
                }
            } catch {}
            setHelp(insecureContextHelp(httpsUrl));
            return;
        }
        showNotice(TOGGLE_NOTICES[result]);
    };

    return (
        <>
            <TopBar
                connected={connected}
                status={status}
                panes={panes}
                notificationsEnabled={notificationsEnabled || stored.toasts}
                onOpenSettings={() => setSettingsOpen(true)}
                envs={envs}
                envId={envId}
                onSelectEnv={selectEnv}
                hosts={hosts}
                hostId={hostId}
                hostStates={hostStates}
                onSelectHost={selectHost}
                view={view}
                onSelectView={setView}
            />
            {showUnreachable && remoteHost && (
                <HostUnreachable host={remoteHost} state={hostState} onRetry={() => void refreshHosts()} onBack={() => selectHost(LOCAL_HOST_ID)} />
            )}
            {!showUnreachable && desktop && hc.attached === null && (
                <DesktopList
                    connected={hc.connected}
                    world={hc.world}
                    onAttach={hc.attach}
                    onRun={hc.run}
                    onKill={onKillTerminal}
                />
            )}
            {!showUnreachable && desktop && hc.attached !== null && (
                <DesktopBar
                    terminal={hc.attached}
                    onDetach={hc.detach}
                    onKill={() => onKillTerminal({ address: hc.attached ?? '', title: hc.attached ?? '' })}
                />
            )}
            {!showUnreachable && desktop && hc.attached !== null && (
                <XTermView
                    key={`hc:${hc.attached}`}
                    connected={activeConnected}
                    keyboardEnabled={keyboardEnabled}
                    armedModifier={armedModifier}
                    onModifierApplied={() => setArmedModifier(null)}
                    send={hc.send}
                    subscribeTerminal={hc.subscribeTerminal}
                    onImageFiles={(files) => void onImageFiles(files)}
                    onCopyText={(text) => void onCopyText(text)}
                    bidi={clientBidi}
                    resizeArmed={resizeArmed}
                    onResizeApplied={() => setResizeArmed(false)}
                />
            )}
            {!showUnreachable && !desktop && (
            <XTermView
                key={envId}
                connected={connected}
                keyboardEnabled={keyboardEnabled}
                armedModifier={armedModifier}
                onModifierApplied={() => setArmedModifier(null)}
                send={send}
                subscribeTerminal={subscribeTerminal}
                onImageFiles={(files) => void onImageFiles(files)}
                onCopyText={(text) => void onCopyText(text)}
                bidi={clientBidi}
                resizeArmed={resizeArmed}
                onResizeApplied={() => setResizeArmed(false)}
            />
            )}
            {pendingCopy !== null && (
                <div className="copy-popup-backdrop">
                    <div className="copy-popup" role="dialog" aria-label="Copy to clipboard">
                        <span className="copy-popup-title">Copied on the host. Tap Copy to put it on this device.</span>
                        <pre className="copy-popup-text">{pendingCopy}</pre>
                        <div className="copy-popup-actions">
                            <button type="button" onClick={() => setPendingCopy(null)}>
                                Dismiss
                            </button>
                            <button type="button" className="copy-popup-copy" onClick={() => void onCopyText(pendingCopy)}>
                                Copy
                            </button>
                        </div>
                    </div>
                </div>
            )}
            {pendingCopy !== null && (
                <div className="copy-bar">
                    <span className="copy-bar-text">{pendingCopy}</span>
                    <button type="button" onClick={() => void onCopyText(pendingCopy)}>
                        Copy
                    </button>
                    <button type="button" aria-label="Dismiss" onClick={() => setPendingCopy(null)}>
                        ✕
                    </button>
                </div>
            )}
            <Composer
                disabled={!activeConnected}
                keyboardEnabled={keyboardEnabled}
                armedModifier={armedModifier}
                onToggleKeyboard={() => setKeyboardEnabled((current) => !current)}
                onToggleModifier={(modifier) => setArmedModifier((current) => (current === modifier ? null : modifier))}
                resizeArmed={resizeArmed}
                onToggleResize={() => setResizeArmed((current) => !current)}
                onSendBytes={(bytes) => activeSend({ type: 'input', data: bytes })}
                onImageFiles={(files) => void onImageFiles(files)}
                uploadingImage={uploadingImage}
            />
            <ToastHost event={settings.toasts ? announced : null} error={lastError} notice={notice} />
            <SettingsSheet
                open={settingsOpen}
                settings={settings}
                onChange={(key, value) => {
                    if (key === 'device') {
                        void onToggleNotifications();
                        return;
                    }
                    setStored((current) => ({ ...current, [key]: value }));
                }}
                onClose={() => setSettingsOpen(false)}
                hosts={hosts}
                hostStates={hostStates}
                onHostsChanged={() => void refreshHosts()}
            />
            <NotificationHelp help={help} onClose={() => setHelp(null)} />
        </>
    );
}
