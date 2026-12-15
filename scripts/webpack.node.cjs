const path = require('node:path');
const webpack = require('webpack');
const { NxAppWebpackPlugin } = require('@nx/webpack/app-plugin');
const git = require('git-rev-sync');
const { version } = require('../package.json');

module.exports = (root, entry, runner) => {
    const production = process.env.NODE_ENV === 'production';

    return {
        target: 'node',
        output: {
            path: path.resolve(root, '../../dist/packages', path.basename(root)),
            library: { type: 'commonjs2' },
            clean: true
        },
        plugins: [
            new webpack.EnvironmentPlugin({
                NX_NODE_APP_VERSION: version,
                NX_NODE_APP_COMMIT: git.short(),
                NX_NODE_APP_BRANCH: git.branch(),
                NX_NODE_APP_BASEHREF: '/'
            }),
            new NxAppWebpackPlugin({
                compiler: 'tsc',
                main: './src/index.ts',
                additionalEntryPoints: [{ entryName: entry, entryPath: runner }],
                tsConfig: './tsconfig.app.json',
                outputHashing: 'none',
                sourceMap: false,
                optimization: production,
                extractLicenses: production,
                fileReplacements: production ? [{
                    replace: path.resolve(root, 'src/environments/environment.ts'),
                    with: path.resolve(root, 'src/environments/environment.prod.ts')
                }] : [],
                externalDependencies: [
                    'bcrypt', 'express', 'isobject', 'minio', 'mongodb',
                    'bufferutil', 'utf-8-validate', 'require_optional'
                ]
            })
        ]
    };
};
