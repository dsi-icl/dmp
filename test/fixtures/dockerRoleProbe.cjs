// Runs inside the DMP image on the disposable test network.
const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');
const { MongoClient } = require('mongodb');
const { Client } = require('minio');
const config = require('./config/config.json');
const [command, name] = process.argv.slice(2);

// Hold the real handlers at the LXD boundary until the probe releases each group.
function mockLxd() {
    const held = new Map(['LXD', 'LXD_MONITOR', 'race', 'old', 'new'].map(group => [group, []]));
    const calls = [];
    require('node:http').createServer((req, res) => {
        if (req.url === '/calls') return res.end(JSON.stringify(calls));
        if (req.url.startsWith('/release/')) {
            const group = req.url.split('/').pop();
            for (const respond of held.get(group)) respond();
            held.delete(group);
            return res.end();
        }
        const respond = () => res.end(JSON.stringify({ metadata: { location: 'node', status: 'Running' } }));
        if (req.url.startsWith('/1.0/instances/')) {
            const id = req.url.split(/[/?]/)[3];
            let group = req.method === 'PUT' ? 'LXD' : 'LXD_MONITOR';
            if (id.startsWith('race-')) group = 'race';
            if (id === 'stale' && req.url.includes('/state?')) group = held.has('old') && !held.get('old').length ? 'old' : 'new';
            const queue = held.get(group);
            calls.push({ id, worker: req.socket.remoteAddress, method: req.method, time: Date.now() });
            if (id.startsWith('long-') && req.url.includes('/state?')) return setTimeout(respond, 9500);
            if (queue) return queue.push(respond);
        }
        respond();
    }).listen(8090);
}

async function recovery(db, jobs, until) {
    const instances = db.collection(config.database.collections.instance_collection);
    const calls = () => fetch(config.lxdEndpoint + '/calls').then(res => res.json());
    const pending = { status: 'PENDING', nextExecutionTime: 1, period: null, priority: 1, counter: 0, history: [] };
    const start = id => ({ ...pending, id, type: 'LXD', metadata: { operation: 'start', instanceId: id } });
    const monitor = id => ({ ...pending, id, type: 'LXD_MONITOR', metadata: { operation: 'state', userId: id } });
    const finished = { status: 'FINISHED', counter: 1, history: { $size: 1 }, claim: { $exists: false } };
    async function seed(batch) {
        await instances.insertMany(batch.map(({ id }) => ({ id, name: id, userId: id })));
        await jobs.insertMany(batch);
    }
    if (command === 'renewal') {
        await fetch(config.lxdEndpoint + '/release/LXD_MONITOR');
        // Several short reads keep one real handler busy beyond the 100s renewal tick.
        await instances.insertMany(Array.from({ length: 12 }, (_, i) => ({
            id: 'long-' + i, name: 'long-' + i, userId: 'long'
        })));
        const begin = Date.now();
        await jobs.insertOne(monitor('long'));
        await until(() => jobs.findOne({ id: 'long', claim: { $exists: true } }));
        const { claim } = await jobs.findOne({ id: 'long' });
        await until(() => jobs.findOne({ id: 'long', 'claim.id': claim.id, 'claim.expiresAt': { $gt: claim.expiresAt } }), 575);
        const elapsed = Date.now() - begin;
        await until(() => jobs.findOne({ id: 'long', ...finished }), 175);
        const reads = await calls();
        assert.equal(reads.length, 24);
        assert.equal(new Set(reads.map(call => call.worker)).size, 1);
        console.log('OK: original owner renewed by', elapsed, 'ms, finished in', Date.now() - begin, 'ms');
        return;
    }
    if (command === 'race') {
        const batch = Array.from({ length: 24 }, (_, i) => start('race-' + i));
        const counts = async () => (await db.admin().serverStatus()).metrics.commands;
        const before = await counts();
        const begin = Date.now();
        await seed(batch);
        const requests = async () => (await calls()).filter(call => call.id.startsWith('race-'));
        await until(async () => (await requests()).length >= 2);
        await fetch(config.lxdEndpoint + '/release/race');
        await until(async () => await jobs.countDocuments({ id: /^race-/, ...finished }) === batch.length);
        const starts = await requests();
        assert(starts.every(call => call.method === 'PUT'));
        assert.deepEqual(starts.map(c => c.id).sort(), batch.map(j => j.id).sort());
        assert.equal(new Set(starts.map(c => c.worker)).size, 2);
        const after = await counts();
        console.log('OK: 2 workers, 24 unique starts, queue to PUT (first/last ms):',
            starts[0].time - begin, starts.at(-1).time - begin, 'findAndModify calls:', after.findAndModify.total - before.findAndModify.total,
            'updates:', after.update.total - before.update.total);
        return;
    }
    if (command === 'stale') {
        await seed([monitor('stale')]);
        const heldReads = async () => (await calls()).filter(call => call.id === 'stale');
        await until(async () => (await heldReads()).length === 2);
        const original = await jobs.findOne({ id: 'stale' });
        await jobs.updateOne({ id: 'stale' }, { $set: { 'claim.expiresAt': 0 } });
        await until(async () => (await heldReads()).length === 4);
        const replacement = await jobs.findOne({ id: 'stale' });
        assert.notEqual(replacement.claim.id, original.claim.id);
        await fetch(config.lxdEndpoint + '/release/old');
        // Both workers have one slot. A new job proves that the old worker finished its write.
        await seed([start('barrier')]);
        await until(() => jobs.findOne({ id: 'barrier', ...finished }));
        assert(await jobs.findOne({ id: 'stale', 'claim.id': replacement.claim.id, counter: 0, history: [] }));
        await fetch(config.lxdEndpoint + '/release/new');
        await until(() => jobs.findOne({ id: 'stale', ...finished }));
        console.log('OK: stale completion could not overwrite the new claim; replacement finished once');
        return;
    }
    if (command === 'interrupt') {
        await seed([start('sent'), monitor('recover')]);
        await until(async () => (await calls()).length === 2);
        return;
    }
    if (command === 'recover') {
        for (const group of ['LXD', 'LXD_MONITOR']) await fetch(config.lxdEndpoint + '/release/' + group);
        await seed([start('ready')]);
        await until(() => jobs.findOne({ id: 'ready', ...finished }));
        assert.equal(await jobs.countDocuments({ claim: { $exists: true } }), 2);
        assert.equal((await calls()).length, 3);
        const expired = await jobs.updateMany({ id: { $in: ['sent', 'recover'] } }, { $set: { 'claim.expiresAt': 0 } });
        assert.equal(expired.modifiedCount, 2);
        await until(() => jobs.findOne({ id: 'recover', ...finished }));
        await until(() => jobs.findOne({ id: 'sent', counter: 1 }));
        const sent = await jobs.findOne({ id: 'sent' });
        const puts = (await calls()).filter(call => call.id === 'sent' && call.method === 'PUT').length;
        console.log('Recovery: monitor finished, interrupted start:', sent.status, 'PUTs:', puts);
        assert.equal(puts, 1);
        assert.equal(sent.status, 'ERROR');
        assert.equal(sent.history.length, 1);
        assert.match(sent.history[0].errors[0], /outcome unknown/i);
        assert.equal(sent.claim, undefined);
        return;
    }
}

async function check() {
    const mongo = new MongoClient(config.database.mongo_url, { serverSelectionTimeoutMS: 15000 });
    async function until(callback, attempts = 100) {
        for (let i = 0; i < attempts; i++) {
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
        } else if (['interrupt', 'recover', 'race', 'stale', 'renewal'].includes(command)) {
            await recovery(db, jobs, until);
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
        } else if (command === 'summary') {
            const studyId = 'fixture';
            const id = 'study-summary:' + studyId;
            const life = { createdUser: 'uploader' };
            await db.collection(config.database.collections.data_collection).insertMany([
                { studyId, value: null, life }, { studyId, value: 10, dataVersion: 1, life },
                { studyId: 'other', value: 1, life }
            ]);
            await jobs.insertOne({
                id, type: 'STUDY_SUMMARY', status: 'PENDING', nextExecutionTime: 1, period: null,
                priority: -1, counter: 0, history: [], metadata: { studyId, revision: 1 }
            });
            await until(() => jobs.findOne({ id, status: 'FINISHED', counter: 1, claim: { $exists: false } }));
            const { counts } = (await jobs.findOne({ id })).metadata;
            assert.equal(counts.numberOfDataRecords, 2);
            assert.equal(counts.numberOfVersionedAdds, 1);
            assert.equal(counts.numberOfUnversionedDeletes, 1);
            assert.deepEqual(counts.dataByUploaders, [{ userId: 'uploader', count: 2 }]);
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
