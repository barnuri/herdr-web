import { withEnv } from './envs';
import { appUrl } from './base';

/** Kept in step with `ImageStore.MAX_BYTES` on the server. */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

const UPLOAD_ENDPOINT = appUrl('images');

/**
 * Pulls image files out of a paste or a drop. `DataTransfer.files` comes back empty for a
 * clipboard image on some mobile browsers, where the bitmap only appears under `items`,
 * so both are read.
 */
export function imageFilesFromDataTransfer(dataTransfer: DataTransfer | null | undefined): File[] {
    if (!dataTransfer) {
        return [];
    }

    const collected: File[] = [...(dataTransfer.files ?? [])];
    for (const item of dataTransfer.items ?? []) {
        if (item.kind !== 'file') {
            continue;
        }
        const file = item.getAsFile();
        if (file && !collected.some((existing) => existing === file || existing.name === file.name)) {
            collected.push(file);
        }
    }
    return collected.filter((file) => file.type.startsWith('image/'));
}

/** Returns the reason to show the user, or null when the file is fine to upload. */
export function validateUploadFile(file: File): string | null {
    if (file.size === 0) {
        return `"${file.name || 'file'}" is empty`;
    }
    if (file.size > MAX_IMAGE_BYTES) {
        return `Files must be ${Math.round(MAX_IMAGE_BYTES / (1024 * 1024))} MB or smaller`;
    }
    return null;
}

/**
 * Quotes a path for the shell: single quotes, with any embedded quote closed, escaped
 * and reopened, so a path with spaces stays one argument.
 */
export function quoteShellPath(filePath: string): string {
    return `'${filePath.replace(/'/g, `'\\''`)}'`;
}

/** Uploads one file and resolves to the absolute path the server saved it at. */
export async function uploadFile(file: File, envId = 'default'): Promise<string> {
    const response = await fetch(withEnv(UPLOAD_ENDPOINT, envId), {
        method: 'POST',
        headers: {
            'Content-Type': file.type || 'application/octet-stream',
            'X-File-Name': encodeURIComponent(file.name),
        },
        body: file,
    });

    const payload = (await response.json().catch(() => null)) as { path?: string; message?: string } | null;
    if (!response.ok || !payload?.path) {
        throw new Error(payload?.message || `Upload failed (${response.status})`);
    }
    return payload.path;
}
