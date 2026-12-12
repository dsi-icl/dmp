
const nxPreset = require('@nx/jest/preset').default;

module.exports = {
    ...nxPreset,
    // Transform ESM-only uuid and the MongoDB driver's dynamic import of node:os.
    transformIgnorePatterns: [
        'node_modules[\\\\/](?!(uuid|mongodb)[\\\\/])',
        '\\.pnp\\.[^\\\\/]+$',
        'test[\\\\/]fixtures[\\\\/]_minio'
    ],
    testTimeout: 60000
};
