const nodeConfig = require('../../scripts/webpack.node.cjs');

module.exports = nodeConfig(__dirname, 'executor', './src/jobExecutorRunner.ts');
