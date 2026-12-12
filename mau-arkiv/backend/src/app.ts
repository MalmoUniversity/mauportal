import 'reflect-metadata'; // Must be first import for TSyringe
import 'dotenv/config';
import express, { Request, Response } from 'express';
import session from 'express-session';
import csrf from 'csurf';
import rateLimit from 'express-rate-limit';
import { setRoutes } from './routes/index';
import navigationManager from './models/navigation/navigation-manager';
import cors from 'cors';
import  config from 'config';
import logger from './core/utils/logger';
import { createLoggingMiddleware } from './middleware/logging-middleware';
import { requestContextMiddleware } from './middleware/di-middleware';
import { createAuditLogMiddleware } from './middleware/audit-log-middleware';
import db from './core/utils/database';
import c from 'config';
import { canAccess } from './core/access';

const app = express();
app.set('trust proxy', 1); // one proxy hop (Nginx)
const PORT = process.env.PORT || 3000;

navigationManager.load(
  config.get('portal-config.path'), 
  config.get('portal-config.root-file'));
  
logger.info('Portal Config Path:', { path: config.get('portal-config.path') });
logger.info('Portal Config Read Model:', { readModel: config.get('portal-config.read-model') });
// Initialize logging
logger.info('Starting MAU Arkiv application', { port: PORT, nodeEnv: process.env.NODE_ENV });

try {
    navigationManager.load("/etc/mau/mau-arkiv/config/portal-main", config.get('portal-config.root-file'));
    logger.info('Navigation configuration loaded successfully');
} catch (error) {
    logger.error('Failed to load navigation configuration', { error: error instanceof Error ? error.message : error });
}

// Middleware
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(express.static('public'));

// Session configuration
const legacySamlConfig = config.has('saml') ? config.get<any>('saml') : undefined;
app.use(session({
    secret: config.has('auth.sessionSecret')
        ? config.get<string>('auth.sessionSecret')
        : legacySamlConfig?.sessionSecret || 'your-secret-key',
    resave: false,
    saveUninitialized: false,
    cookie: {
        secure: process.env.NODE_ENV === 'production', // false in development
        httpOnly: true,
        maxAge: 24 * 60 * 60 * 1000, // 24 hours
        sameSite: 'lax', // Add this - important for cross-origin
        domain: process.env.NODE_ENV === 'production' ? 'yourdomain.com' : undefined
    }
}));

// CSRF protection (session-based). Must come directly after the session
// middleware so everything registered afterwards is covered.
const csrfProtection = csrf({ cookie: false });

// The external IdP posts the SAML response here and cannot have a token;
// this route is protected by the signed assertion instead.
const csrfExempt = ['/api/auth/saml/callback'];

app.use((req: Request, res: Response, next: any) => {
    if (csrfExempt.includes(req.path)) return next();
    csrfProtection(req, res, next);
});

// Rate limiting for frontend routes
const frontendRouteLimiter = rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 200,                 // limit each IP to 200 requests per window
    standardHeaders: true,
    legacyHeaders: false,
});

// Used by Nginx auth_request for /content/*
app.get('/auth/check', (req: Request, res: Response) => {
  const user = req.session?.user;
  if (!user) return res.sendStatus(401);

  const uri = req.get('X-Original-URI') ?? '';
  if (!canAccess(user.roles ?? [], uri)) return res.sendStatus(403);

  res.sendStatus(200);
});

// DI middleware - must come after session middleware
app.use(requestContextMiddleware);

// Add logging middleware
app.use(createLoggingMiddleware({
    enabled: process.env.LOG_HTTP_ENABLED !== 'false',
    logRequestBody: process.env.LOG_HTTP_REQUEST_BODY === 'true',
    logResponseBody: process.env.LOG_HTTP_RESPONSE_BODY === 'true',
    maxBodyLength: parseInt(process.env.LOG_HTTP_MAX_BODY_LENGTH || '1000'),
    skipPaths: ['/favicon.ico', '/robots.txt', '/assets']
}));

const rateLimitEnabled = config.get<boolean>('rate-limit.enabled');
const rateLimitWindowMs = config.get<number>('rate-limit.window-ms');
const rateLimitMaxRequests = config.get<number>('rate-limit.max-requests');
const rateLimitSkippedPathPrefixes = ['/health', '/favicon.ico', '/robots.txt', '/assets'];

const apiRateLimiter = rateLimit({
    windowMs: rateLimitWindowMs,
    limit: rateLimitMaxRequests,
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req: Request) => {
        if (!rateLimitEnabled) {
            return true;
        }

        return rateLimitSkippedPathPrefixes.some((pathPrefix) => req.path.startsWith(pathPrefix));
    },
    handler: (req: Request, res: Response) => {
        logger.warn('Rate limit exceeded', {
            ip: req.ip,
            method: req.method,
            url: req.originalUrl || req.url
        });

        res.status(429).json({
            error: 'Too Many Requests',
            message: 'Rate limit exceeded. Please retry later.'
        });
    }
});

app.use('/api', apiRateLimiter);

// Add audit log middleware (logs user requests to database)
app.use(createAuditLogMiddleware({
    enabled: config.get<boolean>('audit-log.enabled') || false,
    logBody: true,
    maxBodyLength: 5000,
    skipPaths: ['/favicon.ico', '/robots.txt', '/assets', '/health'],
    skipMethods: [] // Log all HTTP methods
}));

// Enable CORS for all routes (make it conditional to be run only in development)
app.use(cors({
    origin: 'http://localhost:4200', // Frontend URL, development only
    credentials: true, // CRITICAL: Allow credentials
    methods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-CSRF-Token']
}));


// CSRF token endpoint - frontend calls this to get a fresh token
app.get('/api/csrf-token', (req: Request, res: Response) => {
    res.json({ token: req.csrfToken() });
});

logger.info('Middleware configured successfully');

// Set up routes
setRoutes(app);

const xslTransformConfig = config.get<string>('archive.xslTransform');
if (xslTransformConfig) {
    if (xslTransformConfig !== 'server' && xslTransformConfig !== 'client') {
        logger.warn('Invalid XSL Transform configuration. Expected "server" or "client". Defaulting to "server".', { xslTransformConfig });
    } else {
        logger.info('XSL Transform configuration', { xslTransform: xslTransformConfig });
    }
} 


// Serve the Angular frontend for all other routes.This is needed for runnig via pm2.
app.get('/', frontendRouteLimiter, (req: Request, res: Response) => {
    res.sendFile('index.html', { root: 'public' });
});

// Serve index.html for all routes starting with 'content' to support client-side routing
app.get('/content/*splat', frontendRouteLimiter, (req: Request, res: Response) => {
    res.sendFile('index.html', { root: 'public' });
});


// Error handling middleware
app.use((error: Error, req: Request, res: Response, next: any) => {
    logger.error('Unhandled application error', { 
        error: error.message,
        stack: error.stack,
        url: req.url,
        method: req.method
    });
    
    res.status(500).json({ 
        error: 'Internal Server Error',
        message: process.env.NODE_ENV === 'development' ? error.message : 'Something went wrong'
    });
});

// Start the server
async function startServer() {
    try {
        // Run database migrations on startup
        logger.info('Running database migrations...');
        await db.migrate.latest();
        logger.info('Database migrations completed successfully');
    } catch (error) {
        logger.error('Database migration failed', { 
            error: error instanceof Error ? error.message : error 
        });
        // Continue starting the server even if migrations fail
        logger.warn('Server starting without migrations');
    }

    app.listen(PORT, () => {
        logger.info(`Server is running on http://localhost:${PORT}`, { 
            port: PORT,
            environment: process.env.NODE_ENV || 'development'
        });
    });
}

// Start the server
startServer();

// Handle graceful shutdown
process.on('SIGTERM', () => {
    logger.info('SIGTERM signal received: closing HTTP server');
    process.exit(0);
});

process.on('SIGINT', () => {
    logger.info('SIGINT signal received: closing HTTP server');
    process.exit(0);
});

// Handle uncaught exceptions
process.on('uncaughtException', (error: Error) => {
    logger.error('Uncaught Exception', { error: error.message, stack: error.stack });
    process.exit(1);
});

process.on('unhandledRejection', (reason: any, promise: Promise<any>) => {
    logger.error('Unhandled Rejection', { reason, promise });
});
