const path = require('node:path');
const webpack = require('webpack');
const { NxAppWebpackPlugin } = require('@nx/webpack/app-plugin');
const { NxReactWebpackPlugin } = require('@nx/react/webpack-plugin');
const git = require('git-rev-sync');
const { version } = require('../../package.json');

const production = process.env.NODE_ENV === 'production';

module.exports = {
    output: { path: path.resolve(__dirname, '../../dist/packages/itmat-ui-react'), clean: true },
    devServer: {
        host: 'localhost',
        port: 4200,
        hot: !production,
        historyApiFallback: true,
        proxy: require('./proxy.conf.js')
    },
    resolve: {
        alias: {
            fs: 'empty',
            http: require.resolve('stream-http'),
            https: require.resolve('https-browserify'),
            url: require.resolve('url/'),
            path: require.resolve('path-browserify'),
            stream: require.resolve('stream-browserify')
        }
    },
    externals: [{
        fs: 'commonjs empty',
        'stream-http': 'commonjs stream-http',
        'https-browserify': 'commonjs https-browserify',
        'url/': 'commonjs url',
        'path-browserify': 'commonjs path-browserify',
        'stream-browserify': 'commonjs stream-browserify'
    }],
    plugins: [
        new webpack.ProvidePlugin({ Buffer: ['buffer', 'Buffer'] }),
        new webpack.EnvironmentPlugin({
            NX_REACT_APP_VERSION: version,
            NX_REACT_APP_COMMIT: git.short(),
            NX_REACT_APP_BRANCH: git.branch(),
            NX_REACT_APP_BASEHREF: '/'
        }),
        new NxAppWebpackPlugin({
            compiler: 'swc',
            main: './src/index.tsx',
            index: './src/index.html',
            polyfills: './src/polyfills.ts',
            tsConfig: './tsconfig.app.json',
            assets: ['./src/assets'],
            styles: ['./src/styles.css'],
            extractLicenses: production,
            mergeExternals: true,
            fileReplacements: production ? [{
                replace: path.resolve(__dirname, 'src/environments/environment.ts'),
                with: path.resolve(__dirname, 'src/environments/environment.prod.ts')
            }] : []
        }),
        new NxReactWebpackPlugin()
    ]
};
