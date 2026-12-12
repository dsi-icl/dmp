import { WebSocketServer } from 'ws';
import MongoStore from 'connect-mongo';
import express from 'express';
import { Express } from 'express';
import { Request, Response, RequestHandler as NativeRequestHandler } from 'express-serve-static-core';
import session from 'express-session';
import rateLimit from 'express-rate-limit';
import http from 'node:http';
import passport from 'passport';
import { db } from '../database/database';
import { fileDownloadControllerInstance } from '../rest/fileDownload';
import 'json-bigint-patch';
import { createProxyMiddleware } from 'http-proxy-middleware';
import { FileUploadSchema, IUserConfig, enumConfigType, enumUserTypes } from '@itmat-broker/itmat-types';
import { IConfiguration } from '@itmat-broker/itmat-cores';
import { userLoginUtils } from '../utils/userLoginUtils';
import * as trpcExpress from '@trpc/server/adapters/express';
import { tokenAuthentication, uploadFileData } from './commonMiddleware';
import multer from 'multer';
import { Readable } from 'stream';
import { z } from 'zod';
import { createtRPCContext } from '@itmat-broker/itmat-apis';
import { APICalls } from './helper';
import { registerContainSocketServer, proxyJupyterUpgrade, rejectJupyterUpgrade, jupyterProxyMiddleware, vncProxyMiddleware, registerVNCSocketServer, initializeProxyCacheCleanup } from '../lxd';
import { Socket } from 'node:net';
import { Logger } from '@itmat-broker/itmat-commons';


export class Router {
    private readonly app: Express;
    private readonly jupyterUpgradeAuth = express();
    private readonly server: http.Server;
    private readonly config: IConfiguration;
    // public readonly proxies: Array<RequestHandler<Request, Response>> = [];

    constructor(config: IConfiguration) {

        this.config = config;
        this.app = express();

        this.app.use(express.json({ limit: '50mb' }));
        this.app.use(express.urlencoded({ extended: true }));

        this.app.use((req, res, next) => {
            db.collections.configs_collection.findOne({
                type: enumConfigType.SYSTEMCONFIG
            })
                .then(async () => {
                    const availablePaths: string[] = (await db.collections.domains_collection.find({ 'life.deletedTime': null }).toArray()).map(el => el.domainPath);
                    // Use a regular expression to match the first path segment after the initial '/'
                    const pathMatch = req.url.match(/^\/([^/]+)/);
                    // If there's a match and it's one of the known base paths, remove it from req.url
                    if (pathMatch && availablePaths.includes(pathMatch[1])) {
                        // Remove the matched segment from req.url
                        req.url = req.url.substring(pathMatch[0].length);
                        // Handle the special case where req.url becomes empty, which should default to '/'
                        if (req.url === '') {
                            req.url = '/';
                        }
                    }
                    next();
                })
                .catch(err => {
                    next(err);
                });
        });

        this.app.set('trust proxy', 1);

        /* save persistent sessions in mongo */
        type MongoStoreOptions = Parameters<typeof MongoStore.create>[0];
        const sessionClient = db.client as unknown as NonNullable<MongoStoreOptions['client']>; // align with connect-mongo's MongoClient declaration

        const sessionMiddleware = session({
            store: process.env['NODE_ENV'] === 'test' ? undefined : MongoStore.create({
                client: sessionClient,
                collectionName: config.database.collections['sessions_collection']
            }),
            secret: this.config.sessionsSecret,
            saveUninitialized: false,
            resave: false,
            rolling: true,
            cookie: {
                maxAge: 2 * 60 * 60 * 1000 /* 2 hour */,
                secure: 'auto'
            }
        });
        this.app.use(sessionMiddleware);


        /* authenticating user of the request */
        const passportInit = passport.initialize();
        const passportSession = passport.session();
        this.app.use(passportInit, passportSession);
        passport.serializeUser(userLoginUtils.serialiseUser);
        passport.deserializeUser(userLoginUtils.deserialiseUser);

        this.app.use(rateLimit({
            windowMs: 1 * 60 * 1000,
            max: async function (req) {
                const minimumQPS = 5000;
                let qps = minimumQPS;
                if (req.user) {
                    const userConfig = await db.collections.configs_collection.findOne({ type: enumConfigType.USERCONFIG, key: req.user.id });
                    if (!userConfig) {
                        qps = minimumQPS;
                    } else {
                        qps = (userConfig.properties as IUserConfig).defaultMaximumQPS ?? minimumQPS;
                    }
                }
                if (req.user?.type === enumUserTypes.ADMIN) {
                    qps = Math.max(qps, 2000);
                }
                return qps;
            }
        }));

        // authentication middleware
        const authenticateToken: NativeRequestHandler = (req, res, next) => {
            let token: string = req.headers.authorization || '';
            if (token.startsWith('Bearer ') || token.startsWith('BEARER')) {
                token = token.slice(7);
            }
            tokenAuthentication(token)
                .then((associatedUser) => {
                    if (associatedUser) {
                        req.user = associatedUser;
                    }
                    next();
                })
                .catch(() => {
                    next();
                });
        };
        this.app.use(authenticateToken);

        // Upgrade events bypass the HTTP app. Resolve client IPs using the same proxy policy.
        this.jupyterUpgradeAuth.set('trust proxy', this.app.get('trust proxy'));
        this.jupyterUpgradeAuth.use(rateLimit({
            windowMs: 60_000,
            limit: 200,
            legacyHeaders: false,
            // The upgrade response is not attached to the socket.
            handler: req => rejectJupyterUpgrade(req.socket, 429)
        }));
        this.jupyterUpgradeAuth.use(sessionMiddleware, passportInit, passportSession, authenticateToken);

        this.server = http.createServer({
            keepAlive: true,
            keepAliveInitialDelay: 0,
            requestTimeout: 0,
            noDelay: true
        }, this.app);

        this.server.timeout = 0;
        this.server.headersTimeout = 0;
        this.server.requestTimeout = 0;
        this.server.keepAliveTimeout = 1000 * 60 * 60 * 24 * 5;
        this.server.on('connection', (socket) => {
            socket.setKeepAlive(true);
            socket.setNoDelay(true);
            socket.setTimeout(0);
            (socket as unknown as Record<string, unknown>)['timeout'] = 0;
        });
    }

    async init() {

        // eslint-disable-next-line @typescript-eslint/no-this-alias
        // const _this = this;

        const apiCalls = new APICalls();

        // webdav
        const webdav_target = `http://localhost:${this.config.webdavPort}`;
        const webdav_proxy = createProxyMiddleware({
            target: webdav_target,
            ws: true,
            xfwd: true,
            autoRewrite: true,
            changeOrigin: true,
            pathRewrite: (path) => {
                const rewrittenPath = path.replace(/^\/webdav/, '/');
                return rewrittenPath;
            },
            on: {
                //TODO local test,  Change 'ProxyReq' to 'proxyReq' to match the correct event name
                proxyReq: function (preq, req: Request, res: Response) {

                    preq.setHeader('Host', req.headers['host'] || 'localhost');
                    preq.setHeader('Origin', req.headers['origin'] || webdav_target);
                    preq.setHeader('Accept', '*/*');
                    preq.setHeader('Connection', 'keep-alive');
                    preq.setHeader('Keep-Alive', 'timeout=120');


                    // Handle authentication
                    if (req.user) {
                        // If user info is available, create Basic auth header
                        const data = `${req.user.id}:token`;
                        preq.setHeader('Authorization', `Basic ${Buffer.from(data).toString('base64')}`);
                    } else {
                        Logger.log('Unauthorized request, webdav_proxy redirecting...');
                        res.status(403).redirect('/');
                        return;
                    }
                    // Special handling for OPTIONS request
                    if (req.method === 'OPTIONS') {
                        preq.setHeader('MS-Author-Via', 'DAV');
                        res.setHeader('DAV', '1,2');
                        res.setHeader('Allow', 'OPTIONS, GET, HEAD, POST, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, COPY, MOVE, LOCK, UNLOCK');
                    }
                },
                proxyRes: function (proxyRes) {

                    if (proxyRes.statusCode === 500) {
                        console.error('WebDAV Server Error:', proxyRes.statusMessage);
                        let body = '';
                        proxyRes.on('data', chunk => {
                            body += chunk.toString();
                        });
                        proxyRes.on('end', () => {
                            Logger.error(`Response Body: ${JSON.stringify(body)}`);
                        });
                    }
                }
            }
        });

        this.app.use('/webdav', webdav_proxy as NativeRequestHandler);

        this.app.use('/trpc/data.uploadStudyFileData', (req, res, next) => {
            uploadFileData(req, res).catch(next); // Ensure any error is passed to next()
        });

        // trpc
        const upload = multer();
        this.app.use(
            '/trpc',
            upload.any(), // Accept any field name for file uploads
            (req, _res, next) => {
                (async () => {
                    try {
                        if (req.files && req.files.length > 0) {
                            const files = req.files || [];
                            const transformedFiles: Record<string, z.infer<typeof FileUploadSchema>[]> = {};

                            for (const file of files) {
                                if (!transformedFiles[file.fieldname]) {
                                    transformedFiles[file.fieldname] = [];
                                }

                                transformedFiles[file.fieldname].push({
                                    createReadStream: () => {
                                        const readableStream = new Readable();
                                        // eslint-disable-next-line @typescript-eslint/no-empty-function
                                        readableStream._read = () => { }; // No-op _read method
                                        readableStream.push(file.buffer);
                                        readableStream.push(null); // Signify the end of the stream
                                        return readableStream;
                                    },
                                    filename: file.originalname,
                                    mimetype: file.mimetype,
                                    encoding: file.encoding,
                                    fieldName: file.fieldname
                                });
                            }
                            req.body.files = transformedFiles; // Attach the transformed files to the request body for later use
                        }
                        next();
                    } catch (error) {
                        next(error);
                    }
                })().catch(next);
            }, trpcExpress.createExpressMiddleware({
                router: apiCalls._listOfTRPCRouters(),
                createContext: createtRPCContext
            }));

        this.app.get('/file/:fileId', fileDownloadControllerInstance.fileDownloadController);


        // set up the proxy and register directly, combine the grapgql's websocket and lxd's websocket

        // Rate limiting for proxy routes (more restrictive due to expensive operations)
        const proxyRateLimiter = rateLimit({
            windowMs: 1 * 60 * 1000, // 1 minute
            max: async function (req) {
                // More restrictive limits for proxy operations
                const baseLimit = 200; // Base limit of 200 requests per minute
                if (req.user?.type === enumUserTypes.ADMIN) {
                    return 500; // Admins get higher limit
                }
                if (req.user) {
                    const userConfig = await db.collections.configs_collection.findOne({ type: enumConfigType.USERCONFIG, key: req.user.id });
                    if (userConfig) {
                        const userQPS = (userConfig.properties as IUserConfig).defaultMaximumQPS;
                        // Convert QPS to requests per minute, but cap at reasonable proxy limit
                        return Math.min(Math.floor((userQPS ?? baseLimit) * 60), 1000);
                    }
                }
                return baseLimit;
            },
            standardHeaders: true,
            legacyHeaders: false
        });

        // Setup HTTP route handlers for Jupyter proxy requests
        const proxyRoutes = ['/jupyter/:instance_id', '/jupyter/:instance_id/*'];
        proxyRoutes.forEach((route) => {
            this.app.use(route, proxyRateLimiter, (req, res, next) => {
                jupyterProxyMiddleware(req, res, next, apiCalls.instanceCore).catch(next);
            });
        });

        // Add VNC proxy routes
        const vncProxyRoutes = ['/matlab/:instance_id', '/matlab/:instance_id/*'];
        vncProxyRoutes.forEach((route) => {
            this.app.use(route, proxyRateLimiter, (req, res, next) => {
                vncProxyMiddleware(req, res, next, apiCalls.instanceCore).catch(next);
            });
        });


        // Create WebSocket server for RTC connections
        const containerWsServer = new WebSocketServer({
            noServer: true
        });

        registerContainSocketServer(containerWsServer, apiCalls.lxdManager);

        // Create WebSocket server for VNC connections
        const vncWsServer = new WebSocketServer({
            noServer: true
        });

        registerVNCSocketServer(vncWsServer, apiCalls.instanceCore);

        // Upgrade handler for WebSocket requests
        this.server.on('upgrade', (req, socket: Socket, head: Buffer) => {

            if (req.url === '/jupyter' || req.url?.startsWith('/jupyter/')) {
                socket.on('error', () => socket.destroy());
                socket.resume(); // Detect disconnects while waiting for auth or the upstream handshake.
                const authRequest = req as Request;
                const authResponse = new http.ServerResponse(req) as Response;
                this.jupyterUpgradeAuth(authRequest, authResponse, (error?: unknown) => {
                    if (socket.destroyed || socket.readableEnded) return;
                    if (error) return rejectJupyterUpgrade(socket, 500);
                    void proxyJupyterUpgrade(req, socket, head, authRequest.user?.id, apiCalls.instanceCore)
                        .catch(() => rejectJupyterUpgrade(socket, 502));
                });
            }
            // handle VNC websocket connections
            else if (req.url?.startsWith('/matlab')) {

                if (req.headers.upgrade?.toLowerCase() === 'websocket') {

                    vncWsServer.handleUpgrade(req, socket, head, (ws) => {
                        vncWsServer.emit('connection', ws, req);
                    });
                } else {
                    socket.destroy();
                }
            }
            // Handle RTC WebSocket connections
            else if (req.url?.startsWith('/rtc')) {

                containerWsServer.handleUpgrade(req, socket, head, (ws) => {
                    containerWsServer.emit('connection', ws, req);  // Forward the upgrade to the container WebSocket server
                });
            }
            // Invalid WebSocket request
            else {
                Logger.error(`Invalid WebSocket upgrade request: ${req.url}`);
                socket.destroy();  // Close socket if the request is not valid
            }
        });

        // Initialize the proxy cache cleanup system
        initializeProxyCacheCleanup();

    }

    public getApp(): Express {
        return this.app;
    }

    // public getProxy(): RequestHandler<Request, Response> {
    //     return this.proxies[0];
    // }

    public getServer(): http.Server {
        return this.server;
    }

}
