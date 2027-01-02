'use strict';

const assert = require('node:assert');
const { existsSync, mkdtempSync, readFileSync, rmSync } = require('node:fs');
const { createRequire } = require('node:module');
const { createServer } = require('node:net');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { run } = require('../build/lib/scripts/34-zigbee2mqtt');
// Comes with mqtt
const mqttPacket = createRequire(require.resolve('mqtt'))('mqtt-packet');

const RESPONSE = 'zigbee2mqtt/bridge/response/backup';
const zip = text => ({ zip: Buffer.from(text).toString('base64') });
const OLD_ERROR = JSON.stringify({ data: {}, error: 'old error', status: 'error' });
const OLD_SUCCESS = JSON.stringify({ data: zip('OLD'), status: 'ok', transaction: 'old' });

/**
 * A broker with Zigbee2MQTT behind it.
 *
 * @param stale old response that is delivered on subscribe, if any
 * @param retain retain flag of the new response
 * @param answer the new response without the transaction
 */
function startBroker(stale, retain, answer) {
    const sockets = [];
    const server = createServer(socket => {
        sockets.push(socket);
        const send = packet => socket.writable && socket.write(mqttPacket.generate(packet));
        const publish = (payload, flag) => send({ cmd: 'publish', topic: RESPONSE, payload, qos: 0, retain: flag });
        const parser = mqttPacket.parser();
        parser.on('packet', packet => {
            if (packet.cmd === 'connect') {
                send({ cmd: 'connack', returnCode: 0, sessionPresent: false });
            } else if (packet.cmd === 'subscribe') {
                send({ cmd: 'suback', messageId: packet.messageId, granted: [0] });
                if (stale !== undefined) {
                    publish(stale, true);
                }
            } else if (packet.cmd === 'publish' && packet.topic === 'zigbee2mqtt/bridge/request/backup') {
                const { transaction } = JSON.parse(packet.payload.toString());
                setTimeout(() => publish(JSON.stringify({ ...answer, transaction }), retain), 50);
            }
        });
        socket.on('data', data => parser.parse(data));
        socket.on('error', () => {});
    });
    return new Promise(resolve =>
        server.listen(0, '127.0.0.1', () =>
            resolve({
                port: server.address().port,
                close: () => {
                    sockets.forEach(socket => socket.destroy());
                    server.close();
                },
            }),
        ),
    );
}

describe('Remote backup of Zigbee2MQTT', () => {
    let dir;
    let broker;

    beforeEach(() => (dir = mkdtempSync(join(tmpdir(), 'backitup-z2m-'))));
    afterEach(() => {
        broker.close();
        rmSync(dir, { recursive: true, force: true });
    });

    async function backup(stale, retain, answer = { data: zip('NEW'), status: 'ok' }) {
        broker = await startBroker(stale, retain, answer);
        const context = {
            backupDir: dir,
            log: { debug: () => {}, error: () => {} },
            fileNames: [],
            done: [],
            types: [],
            errors: {},
        };
        const options = { z2mType: 'remote', z2mUrl: '127.0.0.1', z2mPort: broker.port, z2mBaseTopic: 'zigbee2mqtt' };
        return { context, promise: run({ context, options }) };
    }

    for (const retain of [false, true]) {
        for (const [name, stale] of [
            ['no old response', undefined],
            ['an old error', OLD_ERROR],
            ['an old empty response', ''],
            ['an old successful response', OLD_SUCCESS],
        ]) {
            it(`saves the new backup with ${name} (new response with retain=${retain})`, async () => {
                const { context, promise } = await backup(stale, retain);
                await promise;
                assert.strictEqual(readFileSync(context.fileNames[0], 'utf8'), 'NEW');
                assert.deepStrictEqual(context.done, ['zigbee2mqtt']);
                assert.deepStrictEqual(context.errors, {});
            });
        }
    }

    it('reports an error of the own request', async () => {
        const { context, promise } = await backup(undefined, false, { data: {}, error: 'new error', status: 'error' });
        await assert.rejects(promise, /new error/);
        assert.match(context.errors.zigbee2mqtt, /new error/);
        assert.ok(!existsSync(context.fileNames[0]));
    });
});
