
const nxPreset = require('@nx/jest/preset').default;

module.exports = {
    ...nxPreset,
    // Transform ESM dependencies and the MongoDB driver's dynamic import of node:os.
    transformIgnorePatterns: [
        'node_modules[\\\\/](?!(uuid|mongodb|decode-uri-component|stream-json|stream-chain)[\\\\/])',
        '\\.pnp\\.[^\\\\/]+$',
        'test[\\\\/]fixtures[\\\\/]_minio'
    ],
    testTimeout: 60000
};
