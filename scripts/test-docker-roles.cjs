// Run against one locally built image, with no host ports or external services.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { mkdtempSync, writeFileSync, unlinkSync, rmdirSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');

const image = process.argv[2];
assert(image, 'Usage: node scripts/test-docker-roles.cjs <local-image>');
const network = 'dmp-test-' + randomUUID();
const containers = [];
const mongo = 'mongo@sha256:9690b268c50317b2988a7f84f514a2cdcf4de6836e12c295b48f3a203731fce1';
const minio = 'chainguard/minio@sha256:8f5871e8b468f4495c6c25abd7823e8b41dd8e74eb3c6befc0447a22bcb24ad5';

function docker(...args) {
    return execFileSync('docker', args, { encoding: 'utf8', timeout: 160000 }).trim();
}

function run(alias, ...args) {
    const id = docker('run', '-d', '--pull=never', '--network', network, '--network-alias', alias, ...args);
    containers.push(id);
    return id;
}

const config = require('../packages/itmat-interface/config/config.sample.json');
config.database.mongo_url = 'mongodb://mongo:27017';
config.database.database = 'role_test';
config.server.port = 3080;
config.pollingInterval = 200;
config.useWebdav = false;
config.lxdEndpoint = 'http://probe:8090';
// The client requires non-empty placeholders even for the test network's plain HTTP stub.
config.lxdCertFile = { cert: '-----BEGIN LOCAL HTTP STUB-----', key: '-----BEGIN LOCAL HTTP STUB-----' };
config.sessionsSecret = randomUUID();
config.objectStore = { host: 'storage', port: 9000, useSSL: false, accessKey: 'minioadmin', secretKey: 'minioadmin' };

const dir = mkdtempSync(join(tmpdir(), 'dmp-role-'));
function launch(name, role, ...env) {
    if (role) env.push('DMP_ROLE=' + role);
    return run(name, '-v', dir + ':/itmat-base/config:ro', ...env.flatMap(value => ['-e', value]), image);
}

function stop(id) {
    docker('stop', '-t', '15', id);
    assert.equal(docker('inspect', '-f', '{{.State.ExitCode}}', id), '0');
}

function smoke() {
    run('mongo', '--tmpfs', '/data/db', mongo);
    run('storage', minio, 'server', '/tmp/data');
    const script = resolve(__dirname, '../test/fixtures/dockerRoleProbe.cjs');
    const probe = run('probe', '-v', dir + ':/itmat-base/config:ro', '-v', script + ':/itmat-base/probe.cjs:ro',
        image, 'node', 'probe.cjs', 'mock-lxd');
    const check = (...args) => docker('exec', probe, 'node', 'probe.cjs', ...args);
    check('init');
    if (process.argv[3] === 'renewal') {
        const workers = ['first', 'second'].map(alias => launch(alias, 'executor', 'DMP_JOB_TYPES=LXD_MONITOR'));
        console.log(check('renewal'));
        workers.forEach(stop);
        return;
    }
    if (process.argv[3] === 'recovery') {
        const replica = alias => launch(alias, 'executor', 'DMP_JOB_TYPES=LXD,LXD_MONITOR', 'DMP_JOB_CONCURRENCY=1');
        const first = launch('first', 'executor', 'DMP_JOB_CONCURRENCY=2');
        check('interrupt');
        docker('kill', first);
        assert.equal(docker('wait', first), '137');
        const second = replica('second');
        console.log(check('recover'));
        const third = replica('third');
        console.log(check('race'));
        console.log(docker('stats', '--no-stream', '--format', '{{.CPUPerc}} {{.MemUsage}}', second, third));
        console.log(check('stale'));
        stop(second);
        stop(third);
        return;
    }
    for (const role of [undefined, 'all']) {
        const combined = launch('combined', role);
        check('http', 'combined');
        check('enqueue', role || 'default');
        check('finished', role || 'default');
        stop(combined);
        console.log('OK: HTTP, tRPC, upgrade, job and shutdown:', role || 'default');
    }
    const server = launch('web', 'server');
    check('http', 'web');
    check('enqueue', 'split');
    check('pending', 'split');
    const worker = launch('worker', 'executor');
    check('finished', 'split');
    check('headless', 'worker');
    stop(worker);
    check('http', 'web');
    check('enqueue', 'replacement');
    check('pending', 'replacement');
    const replacement = launch('replacement', 'executor');
    check('finished', 'replacement');
    stop(replacement);
    stop(server);
    console.log('OK: server alone, headless executor, replacement and shutdown');
    const monitors = launch('monitors', 'executor', 'DMP_JOB_TYPES=LXD_MONITOR', 'DMP_JOB_CONCURRENCY=1');
    const actions = launch('actions', 'executor', 'DMP_JOB_TYPES=LXD', 'DMP_JOB_CONCURRENCY=2');
    check('policy');
    stop(monitors);
    stop(actions);
    console.log('OK: 1 slow monitor, 2 concurrent actions, 5 jobs finished once, DMPAPI untouched');
    const summaries = launch('summaries', 'executor', 'DMP_JOB_TYPES=STUDY_SUMMARY', 'DMP_JOB_CONCURRENCY=1');
    check('summary');
    stop(summaries);
    console.log('OK: dedicated summary worker, mixed versions and deletes, DMPAPI untouched');
    const invalid = launch('bad-policy', 'executor', 'DMP_JOB_TYPES=LXD,UNKNOWN');
    assert.equal(docker('wait', invalid), '1');
    console.log('OK: invalid worker policy rejected');
    const bad = launch('invalid', 'invalid');
    assert.equal(docker('wait', bad), '1');
    console.log('OK: invalid role rejected');
}

writeFileSync(join(dir, 'config.json'), JSON.stringify(config));
docker('network', 'create', '--internal', network);
try {
    smoke();
} catch (error) {
    for (const id of containers.slice(3)) console.error(docker('logs', '--tail', '10', id).slice(-800));
    throw error;
} finally {
    if (containers.length) docker('rm', '-fv', ...containers);
    docker('network', 'rm', network);
    unlinkSync(join(dir, 'config.json'));
    rmdirSync(dir);
}
