
const nxPreset = require('@nx/jest/preset').default;

module.exports = {
    ...nxPreset,
    // uuid is ESM-only; let Jest transform it alongside the application.
    transformIgnorePatterns: [
        'node_modules[\\\\/](?!uuid[\\\\/])',
        '\\.pnp\\.[^\\\\/]+$',
        'test[\\\\/]fixtures[\\\\/]_minio'
    ],
    testTimeout: 60000
};
