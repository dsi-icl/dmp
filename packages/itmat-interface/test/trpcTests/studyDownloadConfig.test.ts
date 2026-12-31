import { ConfigRouter, publicProcedure, router } from '@itmat-broker/itmat-apis';
import { ConfigCore } from '@itmat-broker/itmat-cores';
import { defaultSettings, enumConfigType, enumCoreErrors, enumUserTypes, IStudyConfig, IUser } from '@itmat-broker/itmat-types';
import type { CreateNextContextOptions } from '@trpc/server/adapters/next';

const input = { configType: enumConfigType.STUDYCONFIG, key: 'study-a', useDefault: true };
const { showDownloadButton: __unused__showDownloadButton, ...defaults } = defaultSettings.studyConfig;
const legacy = { ...defaults, defaultFileBlocks: [] };

function setup(properties?: IStudyConfig) {
    const findOne = jest.fn().mockResolvedValue(properties ? { id: 'config', properties } : null);
    const updateOne = jest.fn().mockResolvedValue({});
    const db = { collections: { configs_collection: { findOne, updateOne } } };
    const core = new ConfigCore(db as unknown as ConstructorParameters<typeof ConfigCore>[0]);
    const config = new ConfigRouter(publicProcedure, router, core)._router();
    const caller = (type: enumUserTypes) => config.createCaller({
        user: { id: 'test-user', type } as IUser,
        req: {} as CreateNextContextOptions['req'],
        res: {} as CreateNextContextOptions['res']
    });
    return { admin: caller(enumUserTypes.ADMIN), user: caller(enumUserTypes.STANDARD), updateOne };
}

describe('dataset download button configuration', () => {
    test('defaults to hidden if there is no saved config', async () => {
        const { user } = setup();
        expect((await user.getConfig(input)).properties).toHaveProperty('showDownloadButton', false);
    });

    test('continues to read legacy configs without the field', async () => {
        const { user } = setup(legacy);
        expect((await user.getConfig(input)).properties).not.toHaveProperty('showDownloadButton');
    });

    test.each([true, false])('admin can save showDownloadButton=%s', async (showDownloadButton) => {
        const { admin, updateOne } = setup(legacy);
        const properties = { ...legacy, showDownloadButton };
        await admin.editConfig({ configType: input.configType, key: input.key, properties });
        expect(updateOne).toHaveBeenCalledWith(
            { 'type': input.configType, 'key': input.key, 'life.deletedTime': null },
            { $set: { properties } }
        );
    });

    test('non-admins cannot change the setting', async () => {
        const { user, updateOne } = setup(legacy);
        await expect(user.editConfig({
            configType: input.configType,
            key: input.key,
            properties: { ...legacy, showDownloadButton: true }
        })).rejects.toThrow(enumCoreErrors.NO_PERMISSION_ERROR);
        expect(updateOne).not.toHaveBeenCalled();
    });
});
