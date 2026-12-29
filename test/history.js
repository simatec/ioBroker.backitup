// node:assert rather than chai: chai is ESM-only from v5 on, and this file is CommonJS.
const assert = require('node:assert');
const { existsSync, readdirSync } = require('node:fs');
const { join } = require('node:path');
const networkMount = require('../build/lib/networkMount');

const BACKUP_DIR = '/opt/iobroker/backups';
const DATA_DIR = '/opt/iobroker/iobroker-data';
const STORAGES = ['ftp', 'cifs', 'dropbox', 'webdav', 'googledrive', 'onedrive'];
const I18N = join(__dirname, '..', 'admin', 'i18n');

describe('Storage of a backup in the history', () => {
    const { hasNetworkBackupDir } = networkMount;
    /** The directories that the steps looked up in the mount table */
    let lookups;

    /**
     * Sets what the mount table of the system says about the backup directory. Only this is replaced: the real one
     * needs a Linux system with a network share, and it has its own tests in health.js
     *
     * @param share whether the system mounted a network share as the backup directory
     */
    const system = share => {
        networkMount.hasNetworkBackupDir = async (...dirs) => {
            lookups.push(dirs);
            return share;
        };
    };

    beforeEach(() => {
        lookups = [];
    });

    afterEach(() => {
        networkMount.hasNetworkBackupDir = hasNetworkBackupDir;
    });

    /**
     * Runs a history step after a backup without errors
     *
     * @param step historyJSON or historyHTML
     * @param enabled the storages that are switched on in the settings
     * @param systemLang the language of the system
     * @returns what the step wrote to its state
     */
    const written = async (step, enabled = [], systemLang = 'en') => {
        const states = { 'history.json': '[]' };
        const { run } = require(`../build/lib/scripts/${step === 'historyJSON' ? '92' : '90'}-${step}`);
        await run({
            context: {
                adapter: {
                    getStateAsync: async id => (id in states ? { val: states[id] } : null),
                    setStateAsync: async (id, state) => {
                        states[id] = state.val;
                    },
                },
                log: { debug: () => {}, warn: () => {}, error: () => {} },
                backupDir: BACKUP_DIR,
                timestamp: 1798508410348,
                fileNames: [],
                errors: {},
                done: [],
                types: [],
            },
            options: {
                name: 'iobroker',
                ...Object.fromEntries(STORAGES.map(storage => [storage, { enabled: enabled.includes(storage) }])),
                [step]: { enabled: true, systemLang, entriesNumber: 25, dataDir: DATA_DIR },
            },
        });
        return states[step === 'historyJSON' ? 'history.json' : 'history.html'];
    };

    describe('history.json', () => {
        /** The storage of the newest entry */
        const storage = async (enabled, systemLang) =>
            JSON.parse(await written('historyJSON', enabled, systemLang))[0].storage;

        it('names the NAS that the system mounted as the backup directory', async () => {
            system(true);
            assert.strictEqual(await storage(), 'NAS (mounted by the system)');
            assert.strictEqual(await storage([], 'de'), 'NAS (vom System eingebunden)');
            // also the data directory: a share that holds the installation as well does not count
            assert.deepStrictEqual(lookups, [
                [BACKUP_DIR, DATA_DIR],
                [BACKUP_DIR, DATA_DIR],
            ]);
        });

        it('calls a backup on the disk of the system only stored locally', async () => {
            system(false);
            assert.strictEqual(await storage(), 'Only stored locally');
            assert.strictEqual(await storage([], 'de'), 'Nur lokal gespeichert');
        });

        it('lists the storages of the settings without looking at the mounts', async () => {
            system(true);
            assert.strictEqual(await storage(['cifs']), 'NAS / Copy');
            assert.deepStrictEqual(await storage(['ftp', 'dropbox']), ['FTP', 'Dropbox']);
            assert.deepStrictEqual(lookups, []);
        });
    });

    describe('history.html', () => {
        /** The texts behind the time and the type of the entries, the newest first */
        const storages = async (enabled, systemLang) =>
            (await written('historyHTML', enabled, systemLang))
                .split('&nbsp;')
                .map(entry => /^<span class="backup-type-iobroker">.+: iobroker - (.+)<\/span>$/.exec(entry)?.[1]);

        it('names the NAS that the system mounted as the backup directory', async () => {
            system(true);
            assert.deepStrictEqual(await storages(), ['NAS (mounted by the system)']);
            assert.deepStrictEqual(await storages([], 'de'), ['NAS (vom System eingebunden)']);
            assert.deepStrictEqual(lookups, [
                [BACKUP_DIR, DATA_DIR],
                [BACKUP_DIR, DATA_DIR],
            ]);
        });

        it('calls a backup on the disk of the system only stored locally', async () => {
            system(false);
            assert.deepStrictEqual(await storages(), ['Only stored locally']);
            assert.deepStrictEqual(await storages([], 'de'), ['Nur lokal gespeichert']);
        });

        it('lists the storages of the settings without looking at the mounts', async () => {
            system(true);
            assert.deepStrictEqual(await storages(['cifs']), ['NAS: Yes']);
            assert.deepStrictEqual(await storages(['ftp', 'dropbox']), ['Dropbox: Yes', 'FTP-Backup: Yes']);
            assert.deepStrictEqual(lookups, []);
        });
    });

    it('has the text for the NAS of the system in every language', () => {
        const languages = readdirSync(I18N).filter(lang => existsSync(join(I18N, lang, 'translations.json')));
        assert.ok(languages.length >= 11, languages.join(', '));
        for (const lang of languages) {
            assert.ok(require(join(I18N, lang, 'translations.json'))['NAS (mounted by the system)'], lang);
        }
    });
});
