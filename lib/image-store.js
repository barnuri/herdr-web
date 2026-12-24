'use strict';

const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

/**
 * Writes files uploaded from a phone into the working directory of the pane they are
 * meant for, so an agent running there can read them by path without being asked to
 * reach outside its own directory. Failures are returned, not thrown: every one of
 * them maps to an HTTP status the route hands straight back to the browser.
 */
class ImageStore {
    static MAX_BYTES = 10 * 1024 * 1024;

    static DIRECTORY_NAME = '.herdr-web-images';

    // used only when the browser sends no usable file name
    static EXTENSION_BY_MIME_TYPE = {
        'image/png': 'png',
        'image/jpeg': 'jpg',
        'image/webp': 'webp',
        'image/gif': 'gif',
    };

    static MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

    static MAX_FILES = 50;

    // only files this store could have written are ever pruned; img- is the name before files were generalised
    static PRUNABLE_FILENAME = /^(?:img|file)-[\dTZ.-]+-[a-z\d]+(?:\.[a-z\d]{1,10})?$/;

    constructor({ logger = console } = {}) {
        this.logger = logger;
    }

    /** The extension from the browser's file name, else from its mime type, else none. */
    static extensionFor(fileName, mimeType) {
        const fromName = path.extname(String(fileName || '')).slice(1).toLowerCase();
        if (/^[a-z\d]{1,10}$/.test(fromName)) {
            return fromName;
        }
        const normalized = String(mimeType || '')
            .split(';')[0]
            .trim()
            .toLowerCase();
        return ImageStore.EXTENSION_BY_MIME_TYPE[normalized] || '';
    }

    static fileNameFor(extension) {
        const timestamp = new Date().toISOString().replace(/:/g, '-');
        const suffix = Math.random().toString(36).slice(2, 8);
        return `file-${timestamp}-${suffix}${extension ? `.${extension}` : ''}`;
    }

    /**
     * @param {{ buffer: Buffer, mimeType?: string, fileName?: string, cwd?: string }} request
     * @returns {Promise<{ ok: true, path: string } | { ok: false, status: number, message: string }>}
     */
    async save({ buffer, mimeType, fileName, cwd }) {
        if (!buffer || buffer.length === 0) {
            return { ok: false, status: 400, message: 'The uploaded file is empty.' };
        }
        if (buffer.length > ImageStore.MAX_BYTES) {
            const limitMb = Math.round(ImageStore.MAX_BYTES / (1024 * 1024));
            return { ok: false, status: 413, message: `Files must be ${limitMb} MB or smaller.` };
        }

        const extension = ImageStore.extensionFor(fileName, mimeType);
        const directory = path.join(await this.resolveBaseDirectory(cwd), ImageStore.DIRECTORY_NAME);
        try {
            await fsp.mkdir(directory, { recursive: true });
            const filePath = path.join(directory, ImageStore.fileNameFor(extension));
            await fsp.writeFile(filePath, buffer, { mode: 0o600 });
            await this.prune(directory);
            return { ok: true, path: filePath };
        } catch (error) {
            this.logger.error(`herdr-web: failed to save file in ${directory}: ${error.message}`);
            return { ok: false, status: 500, message: 'Could not write the file to the pane folder.' };
        }
    }

    // The pane's cwd comes from herdr, not from the browser, but it can still be stale
    // (the folder was renamed or removed), so it is verified before being written into.
    async resolveBaseDirectory(cwd) {
        if (!cwd) {
            return os.homedir();
        }
        try {
            const stats = await fsp.stat(cwd);
            return stats.isDirectory() ? cwd : os.homedir();
        } catch {
            this.logger.error(`herdr-web: pane folder ${cwd} is unreachable — saving to the home directory instead`);
            return os.homedir();
        }
    }

    /** Drops files past the retention window, then any beyond MAX_FILES, oldest first. */
    async prune(directory) {
        try {
            const entries = await fsp.readdir(directory);
            const described = await Promise.all(
                entries
                    .filter((entry) => ImageStore.PRUNABLE_FILENAME.test(entry))
                    .map(async (entry) => {
                        const filePath = path.join(directory, entry);
                        const stats = await fsp.stat(filePath);
                        return { filePath, modifiedMs: stats.mtimeMs };
                    }),
            );

            const cutoffMs = Date.now() - ImageStore.MAX_AGE_MS;
            const expired = described.filter((candidate) => candidate.modifiedMs < cutoffMs);
            const fresh = described
                .filter((candidate) => candidate.modifiedMs >= cutoffMs)
                .sort((left, right) => left.modifiedMs - right.modifiedMs);
            const surplus = fresh.slice(0, Math.max(0, fresh.length - ImageStore.MAX_FILES));

            await Promise.all([...expired, ...surplus].map((candidate) => fsp.unlink(candidate.filePath)));
        } catch (error) {
            // housekeeping must never fail the upload the user is waiting on
            this.logger.error(`herdr-web: failed to prune ${directory}: ${error.message}`);
        }
    }
}

module.exports = { ImageStore };
