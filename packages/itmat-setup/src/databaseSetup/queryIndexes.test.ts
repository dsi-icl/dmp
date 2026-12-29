import { MongoClient } from 'mongodb';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { addQueryIndex, queryIndexes } from './queryIndexes';

let server: MongoMemoryServer;
let client: MongoClient;

beforeAll(async () => {
    server = await MongoMemoryServer.create();
    client = await MongoClient.connect(server.getUri());
});

afterAll(async () => {
    await client?.close();
    await server?.stop();
});

test.each(['jobs_collection', 'roles_collection', 'log_collection'] as const)('adds only the selected %s index and can run twice', async target => {
    const db = client.db();
    const collection = db.collection('custom_' + target);
    await collection.createIndex({ id: 1 }, { unique: true });
    await collection.insertOne({ id: 'keep' });
    const before = await collection.listIndexes().toArray();
    await addQueryIndex(db, collection.collectionName, target);
    await addQueryIndex(db, collection.collectionName, target);
    const after = await collection.listIndexes().toArray();
    expect(after).toHaveLength(before.length + 1);
    expect(after).toEqual(expect.arrayContaining([...before, expect.objectContaining(queryIndexes[target])]));
    expect(await collection.find({}, { projection: { _id: 0 } }).toArray()).toEqual([{ id: 'keep' }]);
});

test('does not create a missing collection or duplicate a custom index', async () => {
    const db = client.db();
    await expect(addQueryIndex(db, 'missing', 'log_collection')).rejects.toMatchObject({ code: 26 });
    expect(await db.listCollections({ name: 'missing' }).toArray()).toHaveLength(0);

    const roles = db.collection('roles');
    await roles.createIndex({ users: 1, studyId: 1 }, { name: 'custom' });
    const before = await roles.listIndexes().toArray();
    await expect(addQueryIndex(db, 'roles', 'roles_collection')).rejects.toThrow('same keys');
    expect(await roles.listIndexes().toArray()).toEqual(before);
});
