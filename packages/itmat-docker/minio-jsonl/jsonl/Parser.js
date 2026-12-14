// MinIO 8 loads the v1 JSONL path and calls make() for a Node stream.
exports.make = require('stream-json/jsonl/parser.js').default.asStream;
