import { ConfigRouter, publicProcedure, router } from '@itmat-broker/itmat-apis';
import { ConfigCore } from '@itmat-broker/itmat-cores';
import { enumConfigType, enumCoreErrors, enumUserTypes, IUser } from '@itmat-broker/itmat-types';
import type { CreateNextContextOptions } from '@trpc/server/adapters/next';

const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==';
const filter = { 'type': enumConfigType.SYSTEMCONFIG, 'key': null, 'life.deletedTime': null };

function setup(type?: enumUserTypes, matchedCount = 1) {
    const updateOne = jest.fn().mockResolvedValue({ matchedCount });
    const db = { collections: { configs_collection: { updateOne } } };
    const core = new ConfigCore(db as unknown as ConstructorParameters<typeof ConfigCore>[0]);
    const config = new ConfigRouter(publicProcedure, router, core)._router();
    const caller = config.createCaller({
        user: type ? { id: 'test-user', type } as IUser : undefined,
        req: {} as CreateNextContextOptions['req'],
        res: {} as CreateNextContextOptions['res']
    });
    return { caller, updateOne };
}

test.each([png, null])('an admin can update or remove just the icon', async (logoLink) => {
    const { caller, updateOne } = setup(enumUserTypes.ADMIN);
    await expect(caller.setFavicon({ logoLink })).resolves.toEqual({ logoLink });
    expect(updateOne).toHaveBeenCalledWith(filter, { $set: { 'properties.logoLink': logoLink } });
});

test.each([
    [undefined, enumCoreErrors.NOT_LOGGED_IN],
    [enumUserTypes.STANDARD, enumCoreErrors.NO_PERMISSION_ERROR]
])('rejects writes from %s', async (type, error) => {
    const { caller, updateOne } = setup(type);
    await expect(caller.setFavicon({ logoLink: png })).rejects.toThrow(error);
    expect(updateOne).not.toHaveBeenCalled();
});

test.each([
    'data:image/svg+xml;base64,PHN2Zy8+',
    'data:image/png;base64,aGVsbG8=',
    'data:image/png;base64,' + Buffer.alloc(64 * 1024 + 1).toString('base64')
])('does not store unsupported or oversized images (%#)', async (logoLink) => {
    const { caller, updateOne } = setup(enumUserTypes.ADMIN);
    await expect(caller.setFavicon({ logoLink })).rejects.toThrow('Upload a PNG or JPEG');
    expect(updateOne).not.toHaveBeenCalled();
});

test('reports a missing system config without upserting it', async () => {
    const { caller } = setup(enumUserTypes.ADMIN, 0);
    await expect(caller.setFavicon({ logoLink: png })).rejects.toThrow('System config does not exist.');
});
