import { readFileSync } from 'node:fs';
import { MongoClient } from 'mongodb';
import { addQueryIndex } from './databaseSetup/queryIndexes.js';

async function main() {
    const [configPath, target, flag] = process.argv.slice(2);
    if (!configPath || (target !== 'jobs_collection' && target !== 'roles_collection' && target !== 'log_collection') ||
        flag !== '--apply' || process.argv.length !== 5) {
        throw new Error('Usage: addQueryIndex.js <config.json> <jobs_collection|roles_collection|log_collection> --apply');
    }
    const { database } = JSON.parse(readFileSync(configPath, 'utf8'));
    const name = database?.collections?.[target];
    if (![database?.mongo_url, database?.database, name].every(value => typeof value === 'string' && value.trim())) {
        throw new Error('Missing database connection, database name or collection mapping.');
    }

    const client = await MongoClient.connect(database.mongo_url);
    try {
        await addQueryIndex(client.db(database.database), name, target);
        console.log(`Verified query index on ${database.database}.${name}`);
    } finally {
        await client.close();
    }
}

main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
});
