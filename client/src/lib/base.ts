// The client is served under /tui/ (vite `base`), so every absolute URL goes through here.
export const BASE = import.meta.env.BASE_URL;

// When a remote host is selected, the local server forwards /remote/<id>/... to that host's
// herdr-web, so the same client code runs unchanged against a different base path.
let remotePrefix = '';

export function setRemoteHost(id: string | null): void {
    remotePrefix = id ? `/remote/${id}` : '';
}

export function remoteHostId(): string | null {
    return remotePrefix ? remotePrefix.slice('/remote/'.length) : null;
}

/** A URL on whichever host is selected. */
export function appUrl(path: string): string {
    return remotePrefix + BASE + path.replace(/^\/+/, '');
}

/** A URL that always stays on this machine (the hosts registry, push, build checks). */
export function localUrl(path: string): string {
    return BASE + path.replace(/^\/+/, '');
}

/** A server path outside the /tui/ base (the hc bridge), on the selected host. */
export function rootUrl(path: string): string {
    return `${remotePrefix}/${path.replace(/^\/+/, '')}`;
}
