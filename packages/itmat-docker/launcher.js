const role = process.env.DMP_ROLE ?? 'all';
if (!['all', 'server', 'executor'].includes(role)) {
    throw new Error('DMP_ROLE must be all, server or executor');
}

const config = require('./config/config.json');
const Interface = role !== 'executor' && require('./interface').default;
const Executor = role !== 'server' && require('./executor').default;
const web = Interface && new Interface(config);
const executor = Executor && new Executor(config);
const started = Promise.all([web, executor].filter(Boolean).map(runner => runner.start()));
let server;
let stopping = false;
const upgraded = new Set();

function fail(error) {
    console.error(error);
    process.exit(1);
}

async function shutdown() {
    if (stopping) return;
    stopping = true;
    await started;
    const closing = server && new Promise(resolve => server.close(resolve));
    for (const socket of upgraded) socket.destroy();
    await Promise.all([closing, executor && executor.stop()]);
    if (web) await web.stop();
    process.exit(0);
}

process.on('SIGTERM', () => shutdown().catch(fail));
process.on('SIGINT', () => shutdown().catch(fail));

started.then(routers => {
    if (stopping) return;
    console.info(`DMP role: ${role}`);
    if (!web) return;
    const [webRouter] = routers;

    const express = require('express');
    const { rateLimit } = require('express-rate-limit');
    const compression = require('compression');
    const sanitize = require('sanitize-filename');
    const path = require('node:path');
    const fs = require('node:fs');
    const url = require('node:url');
    const http = require('node:http');
    const root = express();

    // For production activating reponse compression
    root.use(compression());

    routers.forEach((router) => {
        // Linking itmat's router on /api
        root.use('/', router.getApp());
    });

    root.set('trust proxy', 1);

    root.use(rateLimit({
        windowMs: 1 * 60 * 1000,
        max: 500
    }));

    // Referencing any other requests to the /public/index.html
    root.use((req, res) => {
        const sanitizedUrl = url.parse(req.originalUrl).pathname.split('/').map(sanitize).filter(Boolean)
        const targetFile = path.posix.join(__dirname, ...sanitizedUrl);
        if (fs.existsSync(targetFile) && fs.lstatSync(targetFile).isFile())
            return res.sendFile(targetFile);
        else
            return res.sendFile(path.posix.join(__dirname, 'index.html'));
    });

    server = http.createServer({
        allowHTTP1: true,
        keepAlive: true,
        keepAliveInitialDelay: 0,
        requestTimeout: 0,
        headersTimeout: 0,
        noDelay: true
    }, root);

    server.timeout = 0;
    server.headersTimeout = 0;
    server.requestTimeout = 0;
    server.keepAliveTimeout = 1000 * 60 * 60 * 24 * 5;
    server.on('connection', (socket) => {
        socket.setKeepAlive(true);
        socket.setNoDelay(true)
        socket.setTimeout(0);
        socket.timeout = 0;
    });

    // Add WebSocket upgrade handling
    server.on('upgrade', (req, socket, head) => {
        // Forward WebSocket upgrade to the interface
        if (stopping) return socket.destroy();
        upgraded.add(socket);
        socket.once('close', () => upgraded.delete(socket));
        webRouter.getServer().emit('upgrade', req, socket, head);
    });

    server.on('error', fail);
    server.listen(config.server.port, () => {
        console.info(`Listening at http://localhost:${config.server.port}/`);
    });
}).catch(fail);
