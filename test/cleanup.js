'use strict';

const assert = require('node:assert');
const { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { getDate, isBackupOfType } = require('../build/lib/tools');
const GoogleDrive = require('../build/lib/googleDriveLib').default;
const OneDrive = require('../build/lib/oneDriveLib').default;

const DATE = '2026_12_16-02_40_00';
const names = type =>
    [1, 2, 3].map(day => `${type}_2026_12_0${day}-02_40_00_backupiobroker.tar.gz`);

// Two are kept per type: only the oldest backup of zigbee.1 and of redis may go
const FILES = [
    ...names('zigbee.1'),
    ...names('zigbee.10'),
    ...names('redis-remote'),
    'zigbee.1-notes.txt',
    'redis_archive.tar.gz',
];
const TYPES = ['zigbee.1', 'redis'];
const DELETED = [names('zigbee.1')[0], names('redis-remote')[0]].sort();

const context = more => ({
    log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    errors: {},
    done: [],
    types: [...TYPES],
    fileNames: [],
    ...more,
});

describe('Cleanup of old backups', () => {
    describe('isBackupOfType', () => {
        it('matches the backups of the type', () => {
            assert.ok(isBackupOfType(`iobroker_${DATE}_backupiobroker.tar.gz`, 'iobroker'));
            assert.ok(isBackupOfType(`iobroker_${getDate()}_suffix_backupiobroker.tar.gz`, 'iobroker'));
            assert.ok(isBackupOfType(`zigbee.1_${DATE}_backupiobroker.tar.gz`, 'zigbee.1'));
            assert.ok(isBackupOfType(`homematic_${DATE}_3.75.7_backupiobroker.tar.sbk.age`, 'homematic'));
            assert.ok(isBackupOfType(`zigbee2mqtt_${DATE}_backup.zip`, 'zigbee2mqtt'));
            assert.ok(isBackupOfType(`redis_${DATE}_backupiobroker.tar.gz`, 'redis'));
            assert.ok(isBackupOfType(`redis-remote_${DATE}_backupiobroker.tar.gz`, 'redis'));
        });

        it('does not match other instances and own files', () => {
            assert.ok(!isBackupOfType(`zigbee.10_${DATE}_backupiobroker.tar.gz`, 'zigbee.1'));
            assert.ok(!isBackupOfType(`jarvis.a_b_${DATE}_backupiobroker.tar.gz`, 'jarvis.a'));
            assert.ok(!isBackupOfType('iobroker-archive', 'iobroker'));
            assert.ok(!isBackupOfType('iobroker_archive.tar.gz', 'iobroker'));
            assert.ok(!isBackupOfType(`${DATE}_backupiobroker.tar.gz`, 'iobroker'));
        });
    });

    describe('Storages', () => {
        let dir;
        let upload;
        const restore = [];
        const stub = (object, method, replacement) => {
            const original = object[method];
            object[method] = replacement;
            restore.push(() => (object[method] = original));
        };

        beforeEach(() => {
            dir = mkdtempSync(join(tmpdir(), 'backitup-'));
            upload = join(dir, 'upload.tar.gz');
            writeFileSync(upload, 'x');
        });

        afterEach(() => {
            restore.splice(0).forEach(undo => undo());
            rmSync(dir, { recursive: true, force: true });
        });

        const directories = {
            local: target => ['78-clean', { backupDir: target }, { deleteBackupAfter: 2 }],
            CIFS: target => ['60-cifs', {}, { dir: target, deleteOldBackup: true, deleteBackupAfter: 2 }],
        };

        for (const [storage, setup] of Object.entries(directories)) {
            it(`${storage}: keeps the files of other backups`, async function () {
                this.timeout(10000);
                const target = join(dir, 'target');
                mkdirSync(target);
                for (const name of FILES) {
                    writeFileSync(join(target, name), 'x');
                }

                const [script, ctxPart, options] = setup(target);
                const { run } = require(`../build/lib/scripts/${script}`);
                const ctx = context({ fileNames: [upload], ...ctxPart });
                await run({ context: ctx, options });

                assert.deepStrictEqual(ctx.errors, {});
                const left = readdirSync(target);
                assert.deepStrictEqual(FILES.filter(name => !left.includes(name)).sort(), DELETED);
            });

            it(`${storage}: keeps the newest backups after an older file is copied back`, async () => {
                const target = join(dir, 'target');
                mkdirSync(target);
                const [oldest, previous, newest] = names('iobroker');
                for (const name of [previous, oldest, newest]) {
                    writeFileSync(join(target, name), 'x');
                    await new Promise(resolve => setTimeout(resolve, 30));
                }

                const [script, ctxPart, options] = setup(target);
                const { run } = require(`../build/lib/scripts/${script}`);
                const ctx = context({ types: ['iobroker'], fileNames: [upload], ...ctxPart });
                await run({ context: ctx, options });

                assert.deepStrictEqual(ctx.errors, {});
                const archives = readdirSync(target).filter(name => isBackupOfType(name, 'iobroker'));
                assert.deepStrictEqual(archives.sort(), [previous, newest]);
            });

            it(`${storage}: keeps this run's backup after the clock moves backward`, async () => {
                const target = join(dir, 'target');
                mkdirSync(target);
                const previous = 'iobroker_2026_11_01-01_59_00_backupiobroker.tar.gz';
                const current = 'iobroker_2026_11_01-01_10_00_backupiobroker.tar.gz';
                const currentPath = join(storage === 'local' ? target : dir, current);
                writeFileSync(join(target, previous), 'previous');
                writeFileSync(currentPath, 'current');

                const [script, ctxPart, options] = setup(target);
                const { run } = require(`../build/lib/scripts/${script}`);
                const ctx = context({ types: ['iobroker'], fileNames: [currentPath], ...ctxPart });
                await run({ context: ctx, options: { ...options, deleteBackupAfter: 1 } });

                assert.deepStrictEqual(ctx.errors, {});
                assert.deepStrictEqual(readdirSync(target), [current]);
            });
        }

        it('Google Drive: keeps the files of other backups', async () => {
            const deleted = [];
            stub(GoogleDrive.prototype, 'createFolder', async () => 'folder');
            stub(GoogleDrive.prototype, 'writeFile', async (_id, _name, stream) => stream.destroy());
            stub(GoogleDrive.prototype, 'getFileOrFolderId', async () => 'folder');
            stub(GoogleDrive.prototype, 'listFilesInFolder', async () =>
                FILES.map((name, i) => ({ id: name, name, modifiedTime: new Date(i * 1000).toISOString() })),
            );
            stub(GoogleDrive.prototype, 'deleteFile', async id => deleted.push(id));

            const { run } = require('../build/lib/scripts/75-googledrive');
            const ctx = context({ fileNames: [upload] });
            await run({
                context: ctx,
                options: { accessJson: '{}', dir: '/backup', deleteOldBackup: true, googledriveDeleteAfter: 2 },
            });
            assert.deepStrictEqual(ctx.errors, {});
            assert.deepStrictEqual(deleted.sort(), DELETED);
        });

        it('OneDrive: keeps the files of other backups', async () => {
            const deleted = [];
            stub(OneDrive.prototype, 'getToken', async () => 'token');
            stub(OneDrive.prototype, 'getFolderChildrenByPath', async () =>
                FILES.map((name, i) => ({ id: name, name, lastModifiedDateTime: new Date(i * 1000).toISOString() })),
            );
            stub(OneDrive.prototype, 'deleteFileById', async ({ itemId }) => deleted.push(itemId));
            stub(OneDrive.prototype, 'fileUpload', async () => ({ id: 'new', name: 'new' }));

            const { run } = require('../build/lib/scripts/55-onedrive');
            const ctx = context({ fileNames: [upload] });
            await run({
                context: ctx,
                options: { onedriveAccessJson: 'x', dir: '/backup', deleteOldBackup: true, onedriveDeleteAfter: 2 },
            });
            assert.deepStrictEqual(ctx.errors, {});
            assert.deepStrictEqual(deleted.sort(), DELETED);
        });
    });
});
