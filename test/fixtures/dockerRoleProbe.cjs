// Runs inside the DMP image on the disposable test network.
const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');
const { MongoClient } = require('mongodb');
const { Client } = require('minio');
const config = require('./config/config.json');
const [command, name] = process.argv.slice(2);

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

if (command === 'http' || command === 'headless') {
    void httpChecks();
} else {
    void check();
}
