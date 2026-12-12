const { execFileSync } = require('node:child_process');
const { setTimeout: delay } = require('node:timers/promises');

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
        const url = `http://127.0.0.1:${port}/minio/health/ready`;
        for (let attempt = 0; attempt < 30; attempt++) {
            const response = await fetch(url, { signal: AbortSignal.timeout(1000) }).catch(() => null);
            if (response?.ok) return [container, port];
            await delay(500);
        }
        throw new Error('MinIO did not become ready.');
    } catch (error) {
        minioContainerTeardown(container);
        throw error;
    }
}

module.exports = { minioContainerSetup, minioContainerTeardown };
