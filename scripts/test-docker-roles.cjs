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
    return execFileSync('docker', args, { encoding: 'utf8', timeout: 60000 }).trim();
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
config.lxdEndpoint = 'https://127.0.0.1:8443';
config.lxdCertFile = { cert: '', key: '' };
config.sessionsSecret = randomUUID();
config.objectStore = { host: 'storage', port: 9000, useSSL: false, accessKey: 'minioadmin', secretKey: 'minioadmin' };

const dir = mkdtempSync(join(tmpdir(), 'dmp-role-'));
function launch(name, role) {
    return run(name, '-v', dir + ':/itmat-base/config:ro', ...(role ? ['-e', 'DMP_ROLE=' + role] : []), image);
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
        image, 'node', '-e', 'setInterval(() => {}, 60000)');
    const check = (...args) => docker('exec', probe, 'node', 'probe.cjs', ...args);
    check('init');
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
