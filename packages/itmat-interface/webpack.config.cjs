const nodeConfig = require('../../scripts/webpack.node.cjs');

module.exports = nodeConfig(__dirname, 'interface', './src/interfaceRunner.ts');
