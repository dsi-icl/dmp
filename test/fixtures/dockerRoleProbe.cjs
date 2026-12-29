// Runs inside the DMP image on the disposable test network.
const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');
const { MongoClient } = require('mongodb');
const { Client } = require('minio');
const config = require('./config/config.json');
const [command, name] = process.argv.slice(2);

// Hold the real handlers at the LXD boundary until the probe releases each group.
function mockLxd() {
    const held = new Map([['LXD', []], ['LXD_MONITOR', []]]);
    require('node:http').createServer((req, res) => {
        if (req.url.startsWith('/release/')) {
            const group = req.url.split('/').pop();
            for (const respond of held.get(group)) respond();
            held.delete(group);
            return res.end();
        }
        const respond = () => res.end(JSON.stringify({ metadata: { location: 'node', status: 'Running' } }));
        const queue = held.get(req.method === 'PUT' ? 'LXD' : 'LXD_MONITOR');
        if (queue && req.url.startsWith('/1.0/instances/')) queue.push(respond);
        else respond();
    }).listen(8090);
}

async function check() {
    const mongo = new MongoClient(config.database.mongo_url, { serverSelectionTimeoutMS: 15000 });
    async function until(callback) {
        for (let i = 0; i < 100; i++) {
            if (await callback()) return;
            await sleep(200);
        }
        throw Error('Timeout waiting for ' + callback);
    }
    try {
        await mongo.connect();
        const db = mongo.db(config.database.database);
        const jobs = db.collection(config.database.collections.jobs_collection);
        if (command === 'init') {
            const storage = new Client({ ...config.objectStore, endPoint: config.objectStore.host });
            await until(() => storage.listBuckets().catch(() => false));
            for (const collection of Object.values(config.database.collections)) await db.createCollection(collection);
        } else if (command === 'policy') {
            const instances = db.collection(config.database.collections.instance_collection);
            const actions = ['start1', 'start2', 'start3'];
            await instances.insertMany([...actions, 'slow'].map(id => ({ id, name: id, userId: id })));
            const pending = { status: 'PENDING', nextExecutionTime: 1, period: null, priority: 1, counter: 0, history: [] };
            await jobs.insertMany([
                { ...pending, id: 'unassigned', type: 'DMPAPI' },
                ...['monitor1', 'monitor2'].map(id => ({
                    ...pending, id, type: 'LXD_MONITOR', metadata: { operation: 'state', userId: 'slow' }
                })),
                ...actions.map(id => ({ ...pending, id, type: 'LXD', metadata: { operation: 'start', instanceId: id } }))
            ]);
            const claimed = type => jobs.countDocuments({ type, claim: { $exists: true } });
            await until(async () => await claimed('LXD_MONITOR') >= 1 && await claimed('LXD') >= 2);
            await sleep(5 * config.pollingInterval);
            assert.equal(await claimed('LXD_MONITOR'), 1);
            assert.equal(await claimed('LXD'), 2);
            await fetch(config.lxdEndpoint + '/release/LXD');
            const finished = { status: 'FINISHED', counter: 1, history: { $size: 1 }, claim: { $exists: false } };
            await until(async () => await jobs.countDocuments({ ...finished, type: 'LXD' }) === 3);
            assert.equal(await claimed('LXD_MONITOR'), 1);
            await fetch(config.lxdEndpoint + '/release/LXD_MONITOR');
            await until(async () => await jobs.countDocuments({ ...finished, id: { $in: ['monitor1', 'monitor2'] } }) === 2);
            assert(await instances.findOne({ id: 'slow', 'lxdState.status': 'Running' }));
            assert(await jobs.findOne({ id: 'unassigned', status: 'PENDING', counter: 0, claim: { $exists: false } }));
        } else if (command === 'enqueue') {
            await jobs.insertOne({
                id: name, type: 'LXD_MONITOR', status: 'PENDING', nextExecutionTime: 1, period: null,
                priority: 1, counter: 0, history: [], metadata: { operation: 'state', userId: 'fixture' }
            });
        } else if (command === 'pending') {
            await sleep(1200);
            const job = await jobs.findOne({ id: name });
            assert.equal(job.status, 'PENDING');
            assert.equal(job.claim, undefined);
        } else if (command === 'finished') {
            await until(() => jobs.findOne({ id: name, status: 'FINISHED' }));
            const job = await jobs.findOne({ id: name });
            assert.equal(job.counter, 1);
            assert.equal(job.history.length, 1);
            assert.equal(job.claim, undefined);
        } else {
            throw Error('Unknown command: ' + command);
        }
    } finally {
        await mongo.close();
    }
}

async function httpChecks() {
    const url = 'http://' + name + ':3080/';
    if (command === 'headless') {
        await assert.rejects(fetch(url), e => e.cause?.code === 'ECONNREFUSED');
        return;
    }
    for (let i = 0; i < 70; i++) {
        const page = await fetch(url).catch(() => null);
        if (!page) {
            await sleep(200);
            continue;
        }
        assert.equal(page.status, 200);
        assert.match(await page.text(), /<html/i);
        const api = await fetch(url + 'trpc/user.whoAmI');
        assert.equal(api.status, 200);
        assert.equal((await api.json()).result.data, null);
        const status = await new Promise((resolve, reject) => {
            require('node:http').get(url + 'jupyter/fixture', {
                headers: { Connection: 'Upgrade', Upgrade: 'websocket' }
            }, response => { response.resume(); resolve(response.statusCode); }).on('error', reject);
        });
        assert.equal(status, 403);
        return;
    }
    throw Error('HTTP service did not start');
}

if (command === 'mock-lxd') {
    mockLxd();
} else if (command === 'http' || command === 'headless') {
    void httpChecks();
} else {
    void check();
}
