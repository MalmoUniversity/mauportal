/// <reference path="../core/types/session.d.ts" />
import { Request, Response } from 'express';
import { SamlStrategy } from '../core/config/saml-config';
import logger from '../core/utils/logger';
import { User } from '../core/types/user.types';
import config from 'config';

const DEFAULT_REDIRECT = '/?authenticated=true';

export interface AuthProviderDefinition {
    id: string;
    name: string;
    caption: string;
    type: 'saml';
    config: any;
}

export interface PublicAuthProvider {
    id: string;
    name: string;
    caption: string;
    type: 'saml';
}

interface RelayStateValue {
    providerId: string;
    returnUrl: string;
}

/**
 * Only allow same-site relative paths such as "/content/foo?x=1".
 * Anything else (absolute URLs, "//host", backslash tricks) falls back to the default.
 */
function safeRedirectPath(target: unknown, fallback = DEFAULT_REDIRECT): string {
    if (typeof target !== 'string' || target.length === 0 || target.length > 2048) return fallback;

    // Must start with exactly one slash. "//evil.com" is protocol-relative, and browsers
    // treat "/\evil.com" like "//evil.com", so backslashes are rejected too.
    if (!target.startsWith('/') || target.startsWith('//') || target.includes('\\')) return fallback;

    // No control characters (tabs and newlines can be used to hide the host)
    if (/[\x00-\x1F\x7F]/.test(target)) return fallback;

    // Final check: it must still resolve to the same origin
    try {
        if (new URL(target, 'http://localhost').origin !== 'http://localhost') return fallback;
    } catch {
        return fallback;
    }
    return target;
}

export class AuthController {
    private strategies = new Map<string, SamlStrategy>();
    private providers: AuthProviderDefinition[] = [];
    private strategyInitialized: Promise<void>;

    constructor() {
        const configuredProviders = config.has('authProviders')
            ? config.get<AuthProviderDefinition[]>('authProviders')
            : [];

        this.providers = configuredProviders.filter(provider =>
            provider.id &&
            provider.name &&
            provider.caption &&
            provider.type === 'saml' &&
            provider.config
        );

        for (const provider of this.providers) {
            this.strategies.set(provider.id, new SamlStrategy(provider.config));
        }

        this.strategyInitialized = this.initialize();
    }

    /**
     * Ensure strategy is initialized before use
     */
    private async ensureInitialized(): Promise<void> {
        await this.strategyInitialized;
    }

    private async initialize(): Promise<void> {
        await Promise.all(Array.from(this.strategies.entries()).map(async ([id, strategy]) => {
            try {
                await strategy.initialize();
                logger.info('SAML provider initialized', { providerId: id });
            } catch (error) {
                logger.error('Failed to initialize SAML provider', {
                    providerId: id,
                    error: error instanceof Error ? error.message : error
                });
            }
        }));
    }

    private encodeRelayState(providerId: string, returnUrl: string): string {
        return Buffer.from(JSON.stringify({ providerId, returnUrl }), 'utf8').toString('base64url');
    }

    private decodeRelayState(value: unknown): RelayStateValue | undefined {
        if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return undefined;

        try {
            const decoded = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as RelayStateValue;
            if (typeof decoded.providerId !== 'string' || typeof decoded.returnUrl !== 'string') return undefined;
            return decoded;
        } catch {
            return undefined;
        }
    }

    providersEndpoint = (req: Request, res: Response) => {
        const publicProviders: PublicAuthProvider[] = this.providers.map(({ id, name, caption, type }) => ({
            id,
            name,
            caption,
            type
        }));
        res.json({ providers: publicProviders });
    };

    private getStrategy(providerId: unknown): SamlStrategy | undefined {
        if (typeof providerId !== 'string') return undefined;
        return this.strategies.get(providerId);
    }

    /**
     * Initiate SAML login
     */
    login = async (req: Request, res: Response) => {
        try {
            await this.ensureInitialized();

            const providerId = req.query.providerId;
            const strategy = this.getStrategy(providerId);
            if (!strategy) {
                return res.status(400).json({ error: 'Unknown or unsupported login provider' });
            }

            // Get the returnUrl from query parameter; only local paths are accepted
            const returnUrl = safeRedirectPath(req.query.returnUrl, '');
            logger.info('Initiating SAML login', { providerId, returnUrl, sessionID: req.sessionID });
                             
            // Pass returnUrl as RelayState to SAML
            const relayState = this.encodeRelayState(String(providerId), returnUrl);
            const loginUrl = await strategy.getLoginUrl(relayState);
            logger.info('Redirecting to SAML IdP for authentication', { loginUrl });
            res.redirect(loginUrl);
        } catch (error) {
            logger.error('Error initiating SAML login', { error: error instanceof Error ? error.message : error });
            res.status(500).json({ error: 'Failed to initiate login' });
        }
    };

    /**
     * Handle SAML callback
     */
    callback = async (req: Request, res: Response) => {
        try {
            await this.ensureInitialized();
            
            logger.debug('Handling SAML callback', { 
                body: req.body, 
                query: req.query,
                sessionID: req.sessionID 
            });

            const relayState = this.decodeRelayState(req.body.RelayState);
            if (!relayState) {
                logger.warn('SAML callback received invalid RelayState');
                return res.redirect('/login?error=callback_failed');
            }

            const strategy = this.getStrategy(relayState.providerId);
            if (!strategy) {
                logger.warn('SAML callback received unknown provider', { providerId: relayState.providerId });
                return res.redirect('/login?error=callback_failed');
            }

            const profile = await strategy.validateCallback(req.body);
            
            logger.info('SAML callback received', { body: req.body, sessionID: req.sessionID });

            if (!profile) {
                logger.warn('SAML authentication failed - no profile returned');
                return res.redirect('/login?error=auth_failed');
            }


            const returnUrl = relayState.returnUrl;
            logger.info('Retrieved RelayState from SAML response', {
                providerId: relayState.providerId,
                returnUrl
            });

            // Store user session
            if (req.session) {
                const user: User = {
                    nameID: profile.nameID,
                    nameIDFormat: profile.nameIDFormat,
                    email: profile.attributes?.["http://schemas.xmlsoap.org/ws/2005/05/identity/claims/upn"]?.[0] || profile.attributes?.email?.[0],
                    displayName: profile.attributes?.["http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name"]?.[0] || profile.attributes?.displayName?.[0],
                    firstName: profile.attributes?.givenName?.[0],
                    lastName: profile.attributes?.sn?.[0],
                    attributes: profile.attributes,
                        roles: [].concat(
                            profile.attributes?.['http://schemas.microsoft.com/ws/2008/06/identity/claims/role'] ?? []
                        ),
                        providerId: relayState.providerId
                };
                
                req.session.user = user;
                
                // Explicitly save session before redirect
                await new Promise<void>((resolve, reject) => {
                    req.session.save((err) => {
                        if (err) {
                            logger.error('Error saving session', { error: err });
                            reject(err);
                        } else {
                            logger.info('Session saved successfully', { 
                                sessionID: req.sessionID,
                                hasUser: !!req.session.user
                            });
                            resolve();
                        }
                    });
                });
            }

            logger.info('SAML authentication successful', { 
                email: profile.attributes?.email?.[0],
                displayName: profile.attributes?.displayName?.[0],
                sessionID: req.sessionID,
                attribute: profile.attributes
            });

            // Redirect to the original URL (local paths only) or default to home
            const redirectUrl = safeRedirectPath(returnUrl);
            logger.info('Redirecting after authentication', { redirectUrl });
            res.redirect(redirectUrl);

            } catch (error) {
            logger.error('Error in SAML callback', { error: error instanceof Error ? error.message : error });
            res.redirect('/login?error=callback_failed');
        }
    };

    /**
     * Get current user information
     */
    me = (req: Request, res: Response) => {
        logger.info('Auth /me endpoint called', { 
            hasSession: !!req.session,
            hasUser: !!req.session?.user,
            sessionID: req.sessionID,
            cookies: req.headers.cookie
        });
        
        if (req.session && req.session.user) {
            res.json({
                authenticated: true,
                user: req.session.user
            });
        } else {
            res.json({
                authenticated: false
            });
        }
    };

    /**
     * Logout
     */
    logout = async (req: Request, res: Response) => {
        try {
            await this.ensureInitialized();
            const user = req.session?.user;
            
            // Destroy session
            req.session?.destroy((err) => {
                if (err) {
                    logger.error('Error destroying session', { error: err });
                }
            });

            // Get SAML logout URL if user was authenticated via SAML
            if (user) {
                const strategy = this.getStrategy(user.providerId);
                if (!strategy) {
                    return res.redirect('/');
                }
                const logoutUrl = await strategy.getLogoutUrl(user.nameID, user.nameIDFormat);
                logger.info('User logged out, redirecting to SAML IdP logout', { email: user.email });
                res.redirect(logoutUrl);
            } else {
                res.redirect('/');
            }
        } catch (error) {
            logger.error('Error during logout', { error: error instanceof Error ? error.message : error });
            res.redirect('/');
        }
    };

    /**
     * Get SAML metadata
     */
    metadata = async (req: Request, res: Response) => {
        try {
            await this.ensureInitialized();
            const strategy = this.getStrategy(req.query.providerId);
            if (!strategy) {
                return res.status(400).json({ error: 'Unknown or unsupported login provider' });
            }
            const metadata = await strategy.getMetadata();
            res.type('application/xml');
            res.send(metadata);
        } catch (error) {
            logger.error('Error generating SAML metadata', { error: error instanceof Error ? error.message : error });
            res.status(500).json({ error: 'Failed to generate metadata' });
        }
    };
}
