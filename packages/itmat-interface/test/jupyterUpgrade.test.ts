import http from 'node:http';
import { AddressInfo, Socket } from 'node:net';
import { InstanceCore } from '@itmat-broker/itmat-cores';
import { MemoryStore } from 'express-rate-limit';
import { WebSocket, WebSocketServer } from 'ws';
import { db } from '../src/database/database';
import { proxyJupyterUpgrade, stopProxyCacheCleanup } from '../src/lxd';
import * as middleware from '../src/server/commonMiddleware';
import { Router } from '../src/server/router';
import config from '../src/utils/configManager';

const host = '127.0.0.1';
const path = '/jupyter/lab/api/kernels/sample/channels';
const protocol = 'v1.kernel.websocket.jupyter.org';
let servers: http.Server[];
let sockets: Set<Socket>;

beforeEach(() => {
    servers = [];
    sockets = new Set();
});

afterEach(async () => {
    for (const socket of sockets) socket.destroy();
    await Promise.all(servers.map(async server => new Promise<void>(resolve => server.close(() => resolve()))));
});

async function listen(server: http.Server) {
    servers.push(server);
    server.on('connection', socket => {
        sockets.add(socket);
        socket.once('close', () => sockets.delete(socket));
    });
    await new Promise<void>(resolve => server.listen(0, host, resolve));
    return (server.address() as AddressInfo).port;
}

async function portal(upstreamPort: number, userId?: string, instanceCore = {
    getProxyInstance: async () => ({ userId: 'owner', lxdState: { hostIp: host }, hostMapPort: upstreamPort })
} as unknown as InstanceCore) {
    return listen(http.createServer().on('upgrade', (req, socket: Socket, head) => {
        socket.on('error', () => socket.destroy());
        socket.resume();
        void proxyJupyterUpgrade(req, socket, head, userId, instanceCore);
    }));
}

async function handshakeStatus(port: number, headers: http.OutgoingHttpHeaders = {}) {
    return new Promise<number>((resolve, reject) => {
        const client = new WebSocket('ws://' + host + ':' + port + path, { headers });
        client.once('unexpected-response', (request, response) => {
            resolve(response.statusCode ?? 0);
            response.destroy();
            request.destroy();
        });
        client.once('open', () => {
            client.terminate();
            reject(new Error('Expected HTTP rejection without a WebSocket upgrade.'));
        });
        client.once('error', reject);
    });
}

test('limits Jupyter upgrades per client before authentication', async () => {
    jest.spyOn(db, 'client', 'get').mockReturnValue({} as typeof db.client);
    const authenticate = jest.spyOn(middleware, 'tokenAuthentication').mockResolvedValue(null);
    const increment = jest.spyOn(MemoryStore.prototype, 'increment');
    try {
        const router = new Router(config);
        await router.init();
        const port = await listen(router.getServer());
        increment.mockResolvedValueOnce({ totalHits: 201, resetTime: new Date() });
        expect(await handshakeStatus(port, { 'X-Forwarded-For': '192.0.2.9, 192.0.2.1' })).toBe(429);
        expect(authenticate).not.toHaveBeenCalled();
        expect(await handshakeStatus(port, { 'X-Forwarded-For': '192.0.2.2' })).toBe(403);
        expect(authenticate).toHaveBeenCalledTimes(1);
        expect(increment.mock.calls).toEqual([['192.0.2.1'], ['192.0.2.2']]);
    } finally {
        stopProxyCacheCleanup();
        jest.restoreAllMocks();
    }
});

test.each([404, 500])('preserves upstream HTTP %s before opening a WebSocket', async status => {
    const upstreamPort = await listen(http.createServer((_req, res) => res.writeHead(status).end()));
    expect(await handshakeStatus(await portal(upstreamPort, 'owner'))).toBe(status);
});

test('uses the verified instance for the container IP fallback on each upgrade', async () => {
    const port = await listen(http.createServer((_req, res) => res.writeHead(404).end()));
    const instance = { id: 'lab', userId: 'owner' };
    const getProxyInstance = jest.fn().mockResolvedValueOnce(instance).mockResolvedValueOnce(null);
    const getContainerIP = jest.fn().mockResolvedValue({ ip: host, port });
    const gateway = await portal(port, 'owner', { getProxyInstance, getContainerIP } as unknown as InstanceCore);
    expect(await handshakeStatus(gateway)).toBe(404);
    expect(getProxyInstance).toHaveBeenCalledTimes(1);
    expect(getContainerIP).toHaveBeenCalledWith(instance, 'owner');
    expect(await handshakeStatus(gateway)).toBe(403);
    expect(getContainerIP).toHaveBeenCalledTimes(1);
});

test.each([undefined, 'different-user'])('rejects non-owner %s before reaching the backend', async userId => {
    const upstream = jest.fn((_req, res: http.ServerResponse) => res.writeHead(500).end());
    const upstreamPort = await listen(http.createServer(upstream));
    expect(await handshakeStatus(await portal(upstreamPort, userId))).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
});

test.each([undefined, protocol])('relays a working kernel connection with subprotocol %s', async subprotocol => {
    const ws = new WebSocketServer({ noServer: true });
    const upstreamPort = await listen(http.createServer().on('upgrade', (req, socket, head) => {
        expect(req.url).toBe(path);
        expect(req.headers.cookie).toBeUndefined();
        expect(req.headers['accept-language']).toBeUndefined();
        ws.handleUpgrade(req, socket, head, peer => {
            peer.on('message', (message, binary) => peer.send(message, { binary }));
        });
    }));
    const port = await portal(upstreamPort, 'owner');
    await new Promise<void>((resolve, reject) => {
        const client = new WebSocket('ws://' + host + ':' + port + path, subprotocol, { headers: { Cookie: 'portal=secret' } });
        client.once('error', reject);
        client.once('open', () => {
            expect(client.protocol).toBe(subprotocol ?? '');
            client.send(Buffer.from([1, 2, 3]));
        });
        client.once('message', (message, binary) => {
            expect(binary).toBe(true);
            expect(message).toEqual(Buffer.from([1, 2, 3]));
            client.close();
            resolve();
        });
    });
});

test('cancels a pending upstream handshake when the browser disconnects', async () => {
    let onUpstreamRequest: () => void;
    let onUpstreamClose: () => void;
    const requested = new Promise<void>(resolve => { onUpstreamRequest = resolve; });
    const closed = new Promise<void>(resolve => { onUpstreamClose = resolve; });
    const upstreamPort = await listen(http.createServer().on('upgrade', (_req, socket: Socket) => {
        socket.once('close', onUpstreamClose);
        socket.once('end', () => socket.end());
        socket.resume();
        onUpstreamRequest();
    }));
    const port = await portal(upstreamPort, 'owner');
    const client = new WebSocket('ws://' + host + ':' + port + path);
    const disconnectError = jest.fn();
    client.on('error', disconnectError);
    const opened = jest.fn();
    client.on('open', opened);
    await requested;
    client.terminate();
    await closed;
    expect(opened).not.toHaveBeenCalled();
}, 4000);
