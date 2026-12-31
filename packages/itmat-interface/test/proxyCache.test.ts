import httpProxy from 'http-proxy';
import type { Response } from 'express';
import type { InstanceCore } from '@itmat-broker/itmat-cores';
import { clearProxyCacheForInstance, jupyterProxyMiddleware, stopProxyCacheCleanup, vncProxyMiddleware } from '../src/lxd';

test('clearing an unknown instance ignores inherited names', () => {
    expect(() => clearProxyCacheForInstance('toString')).not.toThrow();
});

test.each([jupyterProxyMiddleware, vncProxyMiddleware])('%p checks ownership even on cache hits', async middleware => {
    const getProxyInstance = jest.fn().mockResolvedValue({ userId: 'owner', lxdState: { hostIp: '127.0.0.1' }, hostMapPort: 8888 });
    const instanceCore = { getProxyInstance } as unknown as InstanceCore;
    const res = { writeHead: jest.fn(), end: jest.fn() } as unknown as Response;
    const proxy = { on: jest.fn(), web: jest.fn(), close: jest.fn() };
    const create = jest.spyOn(httpProxy, 'createProxyServer').mockReturnValue(proxy as unknown as httpProxy);
    const request = async (id: string) => middleware(
        { params: { instance_id: 'lab' }, user: { id } } as unknown as Parameters<typeof middleware>[0], res, jest.fn(), instanceCore
    );
    try {
        await request('owner');
        expect(getProxyInstance).toHaveBeenCalledTimes(1);
        await request('owner');
        await request('other');
        expect(getProxyInstance).toHaveBeenCalledTimes(3);
        expect(create).toHaveBeenCalledTimes(1);
        expect(proxy.web).toHaveBeenCalledTimes(2);
        expect(res.writeHead).toHaveBeenCalledWith(403, expect.anything());
        clearProxyCacheForInstance('lab');
        expect(proxy.close).toHaveBeenCalledTimes(1);
    } finally {
        stopProxyCacheCleanup();
        create.mockRestore();
    }
});
