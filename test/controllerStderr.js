const assert = require('node:assert');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { createStderrLogger } = require('../build/lib/controllerStderr');
const { run } = require('../build/lib/scripts/10-iobroker');

const V8 =
    'host.my-host 2 optional file(s) are not valid JSON, the backup is still valid: /tmp/backup/files/esphome.admin/tsconfig.json, /tmp/ä.json';
const V8_HINT = 'host.my-host Please ensure that self-created JSON files are valid or inform the adapter developer';
const V7 = 'host.my-host One or more optional files are corrupted: host.my-host /tmp/test.json is not a valid json file';
const V7_HINT = 'host.my-host Please ensure that self-created JSON files are valid';
const FAILED = 'host.my-host Backup not created: Backup does not contain valid objects';

function collect() {
    const logged = [];
    const add = level => text => logged.push([level, text]);
    return { logged, log: { debug: add('debug'), warn: add('warn'), error: add('error') } };
}

function feed(...chunks) {
    const { logged, log } = collect();
    const logger = createStderrLogger(log);
    chunks.forEach(chunk => logger.write(chunk));
    logger.end();
    return logged;
}

describe('stderr of "iobroker backup"', () => {
    it('logs the warnings about optional files as warnings', () => {
        for (const lines of [
            [V8, V8_HINT],
            [V7, V7_HINT],
        ]) {
            const expected = lines.map(line => ['warn', line]);
            assert.deepStrictEqual(feed(`${lines.join('\n')}\n`), expected);
            assert.deepStrictEqual(feed(`${lines.join('\r\n')}\r\n`), expected);
        }
    });

    it('recognizes a warning that arrives in pieces or without a line break at the end', () => {
        assert.deepStrictEqual(feed(V8.slice(0, 20), V8.slice(20, 90), `${V8.slice(90)}\n${V8_HINT}`), [
            ['warn', V8],
            ['warn', V8_HINT],
        ]);
    });

    it('keeps everything else as error, also next to a warning', () => {
        assert.deepStrictEqual(feed(`${V8}\n${FAILED}\n    at foo\n`), [
            ['warn', V8],
            ['error', `${FAILED}\n    at foo`],
        ]);
        assert.deepStrictEqual(feed('\n'), []);
    });

    it('is used by the backup step', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'backitup-'));
        try {
            const cli = join(dir, 'cli.js');
            writeFileSync(
                cli,
                `require('node:fs').writeFileSync(process.argv[3], 'x');
                console.warn(${JSON.stringify(V8)});
                console.error(${JSON.stringify(FAILED)});`,
            );
            const { logged, log } = collect();
            const context = { log, backupDir: dir, fileNames: [], errors: {}, done: [], types: [] };
            assert.strictEqual(await run({ context, options: { workDir: cli } }), 0);
            assert.deepStrictEqual(logged, [
                ['warn', V8],
                ['error', FAILED],
            ]);
            assert.deepStrictEqual(context.errors, {});
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
