'use strict';

const assert = require('node:assert');
const got = require('@esm2cjs/got').default;
const GoogleDrive = require('../build/lib/googleDriveLib').default;
const OneDrive = require('../build/lib/oneDriveLib').default;

const files = Array.from({ length: 312 }, (_, i) => ({
    id: `id${i}`,
    name: `iobroker_${i}_backupiobroker.tar.gz`,
    size: 1,
}));

describe('Paging of large cloud folders (#1613)', () => {
    describe('Google Drive', () => {
        it('collects the files of all pages', async () => {
            const tokens = [];
            const gDrive = new GoogleDrive();
            gDrive.drive = {
                files: {
                    list: ({ pageToken }, cb) => {
                        tokens.push(pageToken);
                        const start = Number(pageToken || 0);
                        const end = start + 100;
                        cb(null, {
                            data: {
                                files: files.slice(start, end),
                                nextPageToken: end < files.length ? String(end) : undefined,
                            },
                        });
                    },
                },
            };

            assert.deepStrictEqual(await gDrive.listFilesInFolder('folder'), files);
            assert.deepStrictEqual(tokens, [undefined, '100', '200', '300']);
        });
    });

    describe('OneDrive', () => {
        const originalGet = got.get;
        let requests;
        let pageSize;

        beforeEach(() => {
            requests = [];
            pageSize = 200;
            got.get = async (url, options) => {
                requests.push(url);
                assert.strictEqual(options.headers.Authorization, 'Bearer token');
                if (!url.includes('/children')) {
                    return { body: { id: 'folder' } };
                }
                const start = Number(new URL(url).searchParams.get('$skiptoken') || 0);
                const end = start + pageSize;
                const body = { value: files.slice(start, end) };
                if (end < files.length) {
                    body['@odata.nextLink'] = `${url.split('?')[0]}?$skiptoken=${end}`;
                }
                return { body };
            };
        });

        afterEach(() => {
            got.get = originalGet;
        });

        it('collects the files of all pages for the cleanup', async () => {
            const children = await new OneDrive().getFolderChildrenByPath({ accessToken: 'token', dir: '/backup' });
            assert.deepStrictEqual(children, files);
            assert.strictEqual(requests.length, 3); // metadata + two pages
        });

        it('collects the files of all pages for the restore list', async () => {
            const log = { error: () => {} };
            const list = await new OneDrive().listBackups({
                accessToken: 'token',
                dir: '/backup',
                types: ['iobroker'],
                log,
            });
            assert.strictEqual(list.iobroker.length, files.length);
        });

        it('stops after a single page', async () => {
            pageSize = 1000;
            const res = await new OneDrive().listChildren({ accessToken: 'token', itemId: 'folder' });
            assert.strictEqual(res.value.length, files.length);
            assert.strictEqual(requests.length, 1);
        });
    });
});
