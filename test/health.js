// node:assert rather than chai: chai is ESM-only from v5 on, and this file is CommonJS.
const assert = require('node:assert');
const { hasStorage, healthFindings, partErrors } = require('../build/lib/health');
const { findMount, hasNetworkBackupDir, isOnSeparateShare, parseMountInfo, withTimeout } = require('../build/lib/networkMount');

/** A system where all is well: a NAS is used, the last check found enough space, nothing failed */
const ok = {
    config: { cifsEnabled: true },
    backupDirOnNetwork: false,
    storage: { diskFree: 20000, ready: true },
    dropboxRefused: false,
    onedriveRenewFailed: false,
    partErrors: {},
};

const checks = findings => findings.map(f => [f.check, f.severity, f.subject]);

describe('Findings for the system health of admin', () => {
    it('reports nothing while all is well, or nothing is known yet', () => {
        assert.deepStrictEqual(healthFindings(ok), []);
        assert.deepStrictEqual(healthFindings({ ...ok, storage: null }), []);
        assert.deepStrictEqual(healthFindings({ ...ok, partErrors: { iobroker: {}, ccu: {} } }), []);
    });

    it('reports too little space for a backup from the last check', () => {
        const [low] = healthFindings({ ...ok, config: {}, storage: { diskFree: 301.4, ready: false } });
        assert.deepStrictEqual([low.check, low.severity, low.lens], ['lowDiskSpace', 'error', 'recovery']);
        assert.ok(low.message.en.startsWith('Only 301 MB are free'), low.message.en);
        assert.ok(low.message.de.includes('nur 301 MB frei'), low.message.de);
    });

    it('warns when the backups stay on this system only', () => {
        const findings = healthFindings({ ...ok, config: { cifsEnabled: false } });
        assert.deepStrictEqual(checks(findings), [['onlyLocalCopies', 'warning', undefined]]);
        for (const storage of ['ftp', 'webdav', 'dropbox', 'onedrive', 'googledrive']) {
            const found = healthFindings({ ...ok, config: { [`${storage}Enabled`]: true } });
            assert.ok(!found.some(f => f.check === 'onlyLocalCopies'), storage);
        }
    });

    it('does not warn when the system mounted a network share as the backup directory', () => {
        assert.deepStrictEqual(healthFindings({ ...ok, config: {}, backupDirOnNetwork: true }), []);
    });

    it('reports a cloud storage that does not accept the authorization any more', () => {
        const config = { dropboxEnabled: true, onedriveEnabled: true };
        assert.deepStrictEqual(healthFindings({ ...ok, config }), []);
        assert.deepStrictEqual(
            checks(healthFindings({ ...ok, config, dropboxRefused: true, onedriveRenewFailed: true })),
            [
                ['cloudTokenExpired', 'error', 'dropbox'],
                ['cloudTokenExpired', 'error', 'onedrive'],
            ],
        );
        // a storage that is switched off is not reported
        assert.deepStrictEqual(healthFindings({ ...ok, dropboxRefused: true, onedriveRenewFailed: true }), []);

        // OneDrive gave no token in the last backup: reported as the token, not again as a failed part
        const [token] = healthFindings({
            ...ok,
            config,
            partErrors: { iobroker: { onedrive: 'Onedrive Token: undefined | Please refresh your Token!' } },
        });
        assert.deepStrictEqual([token.check, token.subject], ['cloudTokenExpired', 'onedrive']);
        assert.ok(token.message.en.startsWith('OneDrive does not accept'), token.message.en);
    });

    it('reports each part that failed in the last backups once', () => {
        const findings = healthFindings({
            ...ok,
            partErrors: {
                iobroker: { mysql: 'Error: Access denied', webdav: 'Error: 507 Insufficient Storage' },
                ccu: { webdav: 'Error: 507 Insufficient Storage', clean: 'EACCES' },
            },
        });
        assert.deepStrictEqual(checks(findings), [
            ['lastBackupPartial', 'warning', 'mysql'],
            ['lastBackupPartial', 'warning', 'webdav'],
            ['lastBackupPartial', 'warning', 'clean'],
        ]);
        assert.strictEqual(
            findings[0].message.en,
            'The last backup "ioBroker" was made, but the part "MySQL" failed: Error: Access denied',
        );
        assert.strictEqual(
            findings[2].message.de,
            'Die letzte Sicherung „Homematic CCU“ wurde erstellt, aber der Teil „clean“ ist fehlgeschlagen: EACCES',
        );
    });

    it('gives every text in every language and at most 20 findings', () => {
        const errors = {};
        for (let i = 0; i < 30; i++) {
            errors[`part${i}`] = 'failed';
        }
        const findings = healthFindings({
            config: { dropboxEnabled: true },
            backupDirOnNetwork: false,
            storage: { diskFree: 100, ready: false },
            dropboxRefused: true,
            onedriveRenewFailed: false,
            partErrors: { iobroker: errors },
        });
        assert.strictEqual(findings.length, 20);
        const all = [...findings, ...healthFindings({ ...ok, config: {} })];
        assert.deepStrictEqual(
            [...new Set(all.map(f => f.check))],
            ['lowDiskSpace', 'cloudTokenExpired', 'lastBackupPartial', 'onlyLocalCopies'],
        );
        for (const finding of all) {
            for (const texts of [finding.title, finding.message]) {
                assert.strictEqual(Object.keys(texts).length, 11);
                assert.ok(
                    Object.values(texts).every(text => text && !/\{\w+\}/.test(text)),
                    JSON.stringify(texts),
                );
            }
        }
    });
});

describe('Backup directory on a network share', () => {
    const DIR = '/opt/iobroker/backups';
    const DATA = '/opt/iobroker/iobroker-data';
    const root = '1 0 0:50 / / rw,relatime shared:1 - zfs rpool/data/subvol-600-disk-0 rw,xattr';
    /** One line of the mount table; every mount has a device of its own unless `device` is given */
    const mount = (id, parent, path, type, device = `0:${100 + id}`) =>
        `${id} ${parent} ${device} / ${path} rw,relatime shared:2 master:3 - ${type} source rw`;

    const table = lines => parseMountInfo([root, ...lines, ''].join('\n'));
    /** Reads the symbolic links `links`; fails if a path on `forbidden` is accessed */
    const reader = (links, forbidden) => path => {
        assert.ok(!forbidden || !`${path}/`.startsWith(`${forbidden}/`), `${path} was accessed`);
        return Promise.resolve(links[path] ?? null);
    };
    const check = (lines, links = {}, forbidden = undefined) =>
        isOnSeparateShare(DIR, DATA, table(lines), reader(links, forbidden));
    /** The type of the file system that the backup directory lies on */
    const typeOf = async (lines, links = {}, forbidden = undefined) =>
        (await findMount(DIR, table(lines), reader(links, forbidden)))?.type;

    it('finds a share that is mounted on the directory', async () => {
        for (const type of ['cifs', 'smb3', 'nfs', 'nfs4', 'fuse.sshfs']) {
            assert.strictEqual(await check([mount(2, 1, DIR, type)]), true, type);
        }
    });

    it('follows symbolic links, but never accesses the share', async () => {
        const nas = mount(2, 1, '/mnt/nas', 'cifs');
        assert.strictEqual(await check([nas], { [DIR]: '/mnt/nas/iobroker/daily' }, '/mnt/nas'), true);
        assert.strictEqual(await check([nas], { [DIR]: '../../mnt/nas' }, '/mnt/nas'), true);
        assert.strictEqual(await check([nas], { [DIR]: '/srv/b', '/srv': '/mnt/nas' }, '/mnt/nas'), true);
    });

    it('resolves ".." after a symbolic link like the kernel', async () => {
        const nas = mount(2, 1, '/mnt/nas', 'cifs');
        // /srv/link/.. is /mnt, not /srv
        const links = { [DIR]: '/srv/link/../nas', '/srv/link': '/mnt/other' };
        assert.strictEqual(await check([nas], links), true);
        assert.strictEqual(await check([mount(2, 1, '/srv/nas', 'cifs')], links), false);
    });

    it('decodes special characters of the mount point', async () => {
        assert.strictEqual(await check([mount(2, 1, '/mnt/my\\040nas', 'cifs')], { [DIR]: '/mnt/my nas/b' }), true);
    });

    it('still warns if the installation is on the same share', async () => {
        assert.strictEqual(await check([mount(2, 1, '/opt/iobroker', 'nfs4')]), false);
        // the whole system
        assert.strictEqual(await isOnSeparateShare(DIR, DATA, parseMountInfo(mount(1, 0, '/', 'nfs4')), reader({})), false);
        // two mounts of the same file system, e.g. two volumes of a container
        const volumes = [mount(2, 1, DIR, 'nfs4', '0:70'), mount(3, 1, DATA, 'nfs4', '0:70')];
        assert.strictEqual(await check(volumes), false);
        // the backups are on another share than the installation
        assert.strictEqual(await check([mount(2, 1, '/opt/iobroker', 'nfs4'), mount(3, 2, DIR, 'cifs')]), true);
    });

    it('takes everything else as local', async () => {
        assert.strictEqual(await check([]), false);
        // another disk is no other device
        assert.strictEqual(await check([mount(2, 1, DIR, 'ext4')]), false);
        // a share somewhere else, also with a similar name
        assert.strictEqual(await check([mount(2, 1, '/mnt/nas', 'cifs'), mount(3, 1, `${DIR}2`, 'nfs')]), false);
        // the NAS is not mounted: the link leads to an empty directory of this system
        assert.strictEqual(await check([], { [DIR]: '/mnt/nas/iobroker' }), false);
        // a local disk that is mounted below a share
        assert.strictEqual(await check([mount(2, 1, '/opt/iobroker', 'nfs'), mount(3, 2, DIR, 'ext4')]), false);
        // links in a circle
        assert.strictEqual(await check([], { [DIR]: '/a', '/a': DIR }), false);
        // no usable mount table
        assert.strictEqual(await isOnSeparateShare(DIR, DATA, parseMountInfo(''), reader({})), false);
    });

    it('leaves out a share that is hidden by a later mount', async () => {
        // on the same directory
        assert.strictEqual(await typeOf([mount(2, 1, DIR, 'nfs'), mount(3, 2, DIR, 'ext4')]), 'ext4');
        // on a directory above it
        assert.strictEqual(await typeOf([mount(2, 1, DIR, 'nfs'), mount(3, 1, '/opt', 'ext4')]), 'ext4');
        // a mount on the root
        assert.strictEqual(await typeOf([mount(2, 1, DIR, 'nfs'), mount(3, 1, '/', 'overlay')]), 'overlay');
    });

    it('does not access autofs and FUSE mounts, which could hang', async () => {
        const links = { [DIR]: '/mnt/nas/iobroker/daily' };
        for (const type of ['autofs', 'fuse', 'fuse.unknown', 'fuseblk']) {
            assert.strictEqual(await check([mount(2, 1, '/mnt/nas', type)], links, '/mnt/nas'), false, type);
        }
        // x-systemd.automount: the share is mounted on top of autofs
        const direct = [mount(2, 1, '/mnt/nas', 'autofs'), mount(3, 2, '/mnt/nas', 'cifs')];
        assert.strictEqual(await check(direct, links, '/mnt/nas'), true);
        // indirect map of autofs: the share is mounted below it
        const indirect = [mount(2, 1, '/mnt', 'autofs'), mount(3, 2, '/mnt/nas', 'nfs4')];
        assert.strictEqual(await check(indirect, links, '/mnt'), true);
    });

    it('gives up when a file system hangs', async () => {
        const hanging = isOnSeparateShare(DIR, DATA, table([]), () => new Promise(() => {}));
        assert.strictEqual(await withTimeout(hanging, 20), false);
        assert.strictEqual(await withTimeout(Promise.resolve(true), 1000), true);
    });

    it('is only needed if no other storage is used', () => {
        assert.strictEqual(hasStorage({}), false);
        assert.strictEqual(hasStorage({ webdavEnabled: true }), true);
    });

    it('answers on every system', async () => {
        assert.strictEqual(typeof (await hasNetworkBackupDir(__dirname, __dirname)), 'boolean');
        assert.strictEqual(typeof (await hasNetworkBackupDir('/does/not/exist', __dirname)), 'boolean');
    });
});

describe('Errors of the parts of a run', () => {
    it('hides the passwords and tokens of the config', () => {
        const config = {
            name: 'iobroker',
            cifs: { enabled: true, pass: 'nasSecret', user: 'admin' },
            mysql: { pass: 'dbSecret', mySqlEvents: [{ pass: 'otherDbSecret' }] },
            dropbox: { accessToken: 'sl.ABCDEF', dropboxTokenType: 'default' },
            ccuEvents: [{ token: 'ccuApiToken' }],
        };
        const errors = partErrors(
            {
                mount: new Error('Command failed: mount -o username=admin,password=nasSecret //nas/backup'),
                mysql: 'mysqldump -pdbSecret failed, also -potherDbSecret',
                dropbox: 'Bearer sl.ABCDEF rejected in default mode',
                ccu: 'token ccuApiToken\n\n   refused',
                empty: '',
            },
            config,
        );
        assert.deepStrictEqual(errors, {
            mount: 'Error: Command failed: mount -o username=admin,password=**** //nas/backup',
            mysql: 'mysqldump -p**** failed, also -p****',
            dropbox: 'Bearer **** rejected in default mode',
            ccu: 'token **** refused',
        });
    });

    it('cuts long texts and knows no errors', () => {
        const [text] = Object.values(partErrors({ webdav: 'x'.repeat(500) }, {}));
        assert.strictEqual(text.length, 200);
        assert.ok(text.endsWith('…'));
        assert.deepStrictEqual(partErrors(undefined, {}), {});
        assert.deepStrictEqual(partErrors({}, {}), {});
    });
});
