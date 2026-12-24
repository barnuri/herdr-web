/** Whether the server's `/meta` reply turns client-side BiDi on; anything but `false` means on. */
export function clientBidiFromMeta(meta: unknown, desktop = false): boolean {
    if (typeof meta !== 'object' || meta === null) {
        return true;
    }
    if (desktop && 'hcClientBidi' in meta && typeof meta.hcClientBidi === 'boolean') {
        return meta.hcClientBidi;
    }
    return (meta as { clientBidi?: unknown }).clientBidi !== false;
}
