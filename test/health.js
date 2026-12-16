// node:assert rather than chai: chai is ESM-only from v5 on, and this file is CommonJS.
const assert = require('node:assert');
const { healthFindings, partErrors } = require('../build/lib/health');

/** A system where all is well: a NAS is used, the last check found enough space, nothing failed */
const ok = {
    config: { cifsEnabled: true },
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
            'Das letzte Backup „Homematic CCU“ wurde erstellt, aber der Teil „clean“ ist fehlgeschlagen: EACCES',
        );
    });

    it('gives every text in every language and at most 20 findings', () => {
        const errors = {};
        for (let i = 0; i < 30; i++) {
            errors[`part${i}`] = 'failed';
        }
        const findings = healthFindings({
            config: { dropboxEnabled: true },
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
