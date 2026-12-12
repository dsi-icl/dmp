const { execFileSync } = require('node:child_process');
const { request } = require('node:http');
const { setTimeout: delay } = require('node:timers/promises');
const { Client } = require('minio');

const MINIO_IMAGE = 'chainguard/minio@sha256:8f5871e8b468f4495c6c25abd7823e8b41dd8e74eb3c6befc0447a22bcb24ad5';

function docker(...args) {
    return execFileSync('docker', args, { encoding: 'utf8' }).trim();
}

function minioContainerTeardown(container) {
    docker('stop', container);
}

async function minioContainerSetup() {
    const container = docker('run', '--rm', '-d', '-p', '127.0.0.1::9000',
        MINIO_IMAGE, 'server', '/tmp/data');
    try {
        const port = Number(docker('port', container, '9000/tcp').split(':')[1]);
        // The health endpoint can return 200 before S3 accepts the tests' first request.
        const client = new Client({
            endPoint: '127.0.0.1',
            port,
            useSSL: false,
            accessKey: 'minioadmin',
            secretKey: 'minioadmin',
            transport: {
                request: (options, callback) => request({ ...options, signal: AbortSignal.timeout(1000) }, callback)
            }
        });
        const maxAttempts = 30;
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
            try {
                await client.listBuckets();
                return [container, port];
            } catch (error) {
                if (attempt === maxAttempts) throw error;
                await delay(500);
            }
        }
    } catch (error) {
        minioContainerTeardown(container);
        throw error;
    }
}

module.exports = { minioContainerSetup, minioContainerTeardown };
