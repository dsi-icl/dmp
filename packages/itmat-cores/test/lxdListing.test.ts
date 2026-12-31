/** @jest-environment node */
import { Logger } from '@itmat-broker/itmat-commons';
import { LxdManager } from '../src/lxd/lxdManager';

function setup(lxdProject?: string) {
    const get = jest.fn();
    const manager = Object.assign(Object.create(LxdManager.prototype), {
        lxdInstance: { get }, lxdAgent: {}, config: { lxdProject }
    }) as LxdManager;
    return { manager, get };
}

test('lists the project once and only returns UI fields in LXD order', async () => {
    const { manager, get } = setup('lab one');
    const instance = {
        name: 'second', description: 'A', status: 'Running', status_code: 103, profiles: ['default'],
        type: 'container', architecture: 'x86_64', created_at: 'start', last_used_at: 'last',
        config: { 'user.username': 'user', 'limits.cpu': '2', 'limits.memory': '4GiB', 'user.user-data': 'private' }
    };
    get.mockResolvedValue({ data: { metadata: [instance, { ...instance, name: 'first', config: {} }] } });
    const expected = {
        name: 'second', description: 'A', status: 'Running', statusCode: 103, profiles: ['default'],
        type: 'container', architecture: 'x86_64', creationDate: 'start', lastUsedDate: 'last',
        username: 'user', cpuLimit: '2', memoryLimit: '4GiB'
    };
    await expect(manager.getInstances()).resolves.toEqual({
        data: [expected, { ...expected, name: 'first', username: 'N/A', cpuLimit: 'N/A', memoryLimit: 'N/A' }]
    });
    expect(get.mock.calls).toEqual([['/1.0/instances?project=lab%20one&recursion=1']]);
});

test('an empty default project needs no additional requests', async () => {
    const { manager, get } = setup();
    get.mockResolvedValue({ data: { metadata: [] } });
    await expect(manager.getInstances()).resolves.toEqual({ data: [] });
    expect(get.mock.calls).toEqual([['/1.0/instances?project=default&recursion=1']]);
});

test('reports a failed list request instead of returning an empty project', async () => {
    const { manager, get } = setup();
    const log = jest.spyOn(Logger, 'error').mockImplementation(() => undefined);
    try {
        get.mockRejectedValue(new Error('Unavailable'));
        await expect(manager.getInstances()).resolves.toEqual({ error: true, data: 'Error: Unavailable' });
    } finally {
        log.mockRestore();
    }
});
