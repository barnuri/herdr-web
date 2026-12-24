import { afterEach, describe, expect, it, vi } from 'vitest';
import { MAX_IMAGE_BYTES, imageFilesFromDataTransfer, quoteShellPath, uploadFile, validateUploadFile } from './terminal-image';

function fileOf(name: string, type: string, size = 8): File {
    return { name, type, size } as File;
}

function dataTransferOf(
    files: readonly File[],
    items: ReadonlyArray<{ kind: string; file: File | null }>,
): DataTransfer {
    return {
        files,
        items: items.map((item) => ({ kind: item.kind, getAsFile: () => item.file })),
    } as unknown as DataTransfer;
}

afterEach(() => {
    vi.unstubAllGlobals();
});

describe('imageFilesFromDataTransfer', () => {
    it('returns nothing without a data transfer', () => {
        expect(imageFilesFromDataTransfer(null)).toEqual([]);
        expect(imageFilesFromDataTransfer(undefined)).toEqual([]);
    });

    it('reads images from the files list', () => {
        const png = fileOf('shot.png', 'image/png');
        expect(imageFilesFromDataTransfer(dataTransferOf([png], []))).toEqual([png]);
    });

    it('falls back to items when the files list is empty', () => {
        const png = fileOf('pasted.png', 'image/png');
        expect(imageFilesFromDataTransfer(dataTransferOf([], [{ kind: 'file', file: png }]))).toEqual([png]);
    });

    it('does not duplicate a file present in both places', () => {
        const png = fileOf('shot.png', 'image/png');
        expect(imageFilesFromDataTransfer(dataTransferOf([png], [{ kind: 'file', file: png }]))).toHaveLength(1);
    });

    it('ignores string items and non-image files', () => {
        const text = fileOf('notes.txt', 'text/plain');
        expect(imageFilesFromDataTransfer(dataTransferOf([text], [{ kind: 'string', file: null }]))).toEqual([]);
    });
});

describe('validateUploadFile', () => {
    it('accepts any non-empty file inside the size cap', () => {
        expect(validateUploadFile(fileOf('a.png', 'image/png'))).toBeNull();
        expect(validateUploadFile(fileOf('doc.pdf', 'application/pdf'))).toBeNull();
        expect(validateUploadFile(fileOf('IMG.heic', 'image/heic'))).toBeNull();
    });

    it('rejects empty and oversized files', () => {
        expect(validateUploadFile(fileOf('a.png', 'image/png', 0))).toMatch(/empty/);
        expect(validateUploadFile(fileOf('big.zip', 'application/zip', MAX_IMAGE_BYTES + 1))).toMatch(/10 MB or smaller/);
    });
});

describe('quoteShellPath', () => {
    it('keeps a path with spaces as one argument', () => {
        expect(quoteShellPath('/Users/me/my repo/a.png')).toBe("'/Users/me/my repo/a.png'");
    });

    it('escapes an embedded single quote', () => {
        expect(quoteShellPath("/Users/me/o'brien/a.png")).toBe("'/Users/me/o'\\''brien/a.png'");
    });
});

describe('uploadFile', () => {
    it('posts the raw file with its content type and encoded name, and returns the saved path', async () => {
        const fetchMock = vi.fn().mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => ({ ok: true, path: '/repo/.herdr-web-images/file-1.png' }),
        });
        vi.stubGlobal('fetch', fetchMock);

        const file = fileOf('my photo.png', 'image/png');
        await expect(uploadFile(file)).resolves.toBe('/repo/.herdr-web-images/file-1.png');

        const [url, init] = fetchMock.mock.calls[0];
        expect(url).toBe('/images');
        expect(init.method).toBe('POST');
        expect(init.headers['Content-Type']).toBe('image/png');
        expect(init.headers['X-File-Name']).toBe('my%20photo.png');
        expect(init.body).toBe(file);
    });

    it('sends a generic content type when the browser gives none', async () => {
        const fetchMock = vi.fn().mockResolvedValue({
            ok: true,
            status: 200,
            json: async () => ({ ok: true, path: '/repo/.herdr-web-images/file-2' }),
        });
        vi.stubGlobal('fetch', fetchMock);

        await uploadFile(fileOf('notes', ''));

        const [, init] = fetchMock.mock.calls[0];
        expect(init.headers['Content-Type']).toBe('application/octet-stream');
    });

    it('surfaces the server message on a rejected upload', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn().mockResolvedValue({
                ok: false,
                status: 413,
                json: async () => ({ ok: false, message: 'Files must be 10 MB or smaller.' }),
            }),
        );

        await expect(uploadFile(fileOf('a.zip', 'application/zip'))).rejects.toThrow(/10 MB or smaller/);
    });

    it('falls back to the status code when the body carries no message', async () => {
        vi.stubGlobal(
            'fetch',
            vi.fn().mockResolvedValue({
                ok: false,
                status: 500,
                json: async () => {
                    throw new Error('not json');
                },
            }),
        );

        await expect(uploadFile(fileOf('a.png', 'image/png'))).rejects.toThrow(/Upload failed \(500\)/);
    });
});
