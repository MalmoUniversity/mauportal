/// <reference path="../core/types/session.d.ts" />
import { Request, Response } from 'express';
import { SamlProviderConfig, SamlStrategy } from '../core/config/saml-config';
import { OpenIDConfig, OpenIDStrategy } from '../core/config/openid-config';
import logger from '../core/utils/logger';
import { User } from '../core/types/user.types';
import config from 'config';
import type { AuthProvider } from '@mau-arkiv/shared';
import type { OpenIDAuthTransaction } from '../core/types/session';

const DEFAULT_REDIRECT = '/?authenticated=true';
const OPENID_TRANSACTION_TTL_MS = 10 * 60 * 1000;
const MAX_OPENID_TRANSACTIONS = 5;

interface BaseAuthProviderDefinition {
    id: string;
    name: string;
    caption: string;
}

interface SamlAuthProviderDefinition extends BaseAuthProviderDefinition {
    type: 'saml';
    config: SamlProviderConfig;
}

interface OpenIDAuthProviderDefinition extends BaseAuthProviderDefinition {
    type: 'oidc';
    config: OpenIDConfig;
}

export type AuthProviderDefinition = SamlAuthProviderDefinition | OpenIDAuthProviderDefinition;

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
    private strategies = new Map<string, SamlStrategy | OpenIDStrategy>();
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
            (provider.type === 'saml' || provider.type === 'oidc') &&
            provider.config
        );

        for (const provider of this.providers) {
            const strategy = provider.type === 'saml'
                ? new SamlStrategy(provider.config)
                : new OpenIDStrategy(provider.config);
            this.strategies.set(provider.id, strategy);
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
                logger.info('Authentication provider initialized', { providerId: id });
            } catch (error) {
                logger.error('Failed to initialize authentication provider', {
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

    /**
     * Return the configured authentication providers as public provider metadata.
     * @param req - The incoming Express request.
     * @param res - The Express response used to send the provider list.
     */
    getIdpProvidersList(req: Request, res: Response): void {
        const publicProviders: AuthProvider[] = this.providers.map(({ id, name, caption, type }) => ({
            id,
            name,
            caption,
            type
        }));
        res.json({ providers: publicProviders });
    }

    /**
     * Return the SAML strategy for a configured provider.
     * @param providerId - The provider identifier to look up.
     * @returns The provider's SAML strategy, if configured.
     */
    private getSamlStrategy(providerId: unknown): SamlStrategy | undefined {
        if (typeof providerId !== 'string') return undefined;
        const strategy = this.strategies.get(providerId);
        return strategy instanceof SamlStrategy ? strategy : undefined;
    }

    /**
     * Return the initialized OpenID Connect strategy for a configured provider.
     * @param providerId - The provider identifier to look up.
     * @returns The provider's OIDC strategy, if configured.
     */
    private getOpenIDStrategy(providerId: unknown): OpenIDStrategy | undefined {
        if (typeof providerId !== 'string') return undefined;
        const strategy = this.strategies.get(providerId);
        return strategy instanceof OpenIDStrategy ? strategy : undefined;
    }

    /**
     * Persist the current Express session before redirecting to or away from an identity provider.
     * @param req - The request whose session should be saved.
     * @returns A promise that resolves when the session store confirms the save.
     */
    private async saveSession(req: Request): Promise<void> {
        if (!req.session) {
            throw new Error('Authentication requires an active session');
        }

        await new Promise<void>((resolve, reject) => {
            req.session.save(error => error ? reject(error) : resolve());
        });
    }

    /**
     * Initiate authentication with the requested SAML or OpenID Connect provider.
     * @param req - The incoming Express request. The providerId and optional returnUrl are read from the query.
     * @param res - The Express response used to redirect to the identity provider.
     * @returns A promise that resolves after the login response is sent.
     */
    async login(req: Request, res: Response): Promise<void> {
        try {
            await this.ensureInitialized();

            const providerId = typeof req.query.providerId === 'string' ? req.query.providerId : undefined;
            const provider = this.providers.find(candidate => candidate.id === providerId);
            if (!provider) {
                res.status(400).json({ error: 'Unknown or unsupported login provider' });
                return;
            }

            // Get the returnUrl from query parameter; only local paths are accepted
            const returnUrl = safeRedirectPath(req.query.returnUrl, '');

            if (provider.type === 'saml') {
                const strategy = this.getSamlStrategy(provider.id);
                if (!strategy) {
                    res.status(400).json({ error: 'Unknown or unsupported login provider' });
                    return;
                }

                logger.info('Initiating SAML login', { providerId, returnUrl, sessionID: req.sessionID });
                const relayState = this.encodeRelayState(provider.id, returnUrl);
                const loginUrl = await strategy.getLoginUrl(relayState);
                logger.info('Redirecting to SAML IdP for authentication', { loginUrl });
                res.redirect(loginUrl);
                return;
            }

            const strategy = this.getOpenIDStrategy(provider.id);
            if (!strategy) {
                res.status(400).json({ error: 'Unknown or unsupported login provider' });
                return;
            }
            if (!req.session) {
                throw new Error('OpenID Connect authentication requires an active session');
            }

            const now = Date.now();
            const transactions = req.session.openIDAuthTransactions ?? {};
            for (const [state, transaction] of Object.entries(transactions)) {
                if (now - transaction.createdAt > OPENID_TRANSACTION_TTL_MS) {
                    delete transactions[state];
                }
            }

            const existingTransactions = Object.entries(transactions)
                .sort(([, a], [, b]) => a.createdAt - b.createdAt);
            while (existingTransactions.length >= MAX_OPENID_TRANSACTIONS) {
                const oldestTransaction = existingTransactions.shift();
                if (!oldestTransaction) break;
                delete transactions[oldestTransaction[0]];
            }

            const { state, nonce, codeVerifier } = strategy.createTransaction();
            const transaction: OpenIDAuthTransaction = {
                providerId: provider.id,
                returnUrl,
                nonce,
                codeVerifier,
                createdAt: now
            };
            transactions[state] = transaction;
            req.session.openIDAuthTransactions = transactions;
            await this.saveSession(req);

            const loginUrl = strategy.getLoginUrl(state, nonce, codeVerifier);
            logger.info('Initiating OpenID Connect login', { providerId, sessionID: req.sessionID });
            res.redirect(loginUrl);
        } catch (error) {
            logger.error('Error initiating authentication', { error: error instanceof Error ? error.message : error });
            res.status(500).json({ error: 'Failed to initiate login' });
        }
    }

    /**
     * Handle the SAML identity-provider callback and establish the user session.
     * @param req - The incoming Express callback request containing the SAML response.
     * @param res - The Express response used to complete or reject authentication.
     * @returns A promise that resolves after the callback response is sent.
     */
    async callback(req: Request, res: Response): Promise<void> {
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
                res.redirect('/login?error=callback_failed');
                return;
            }

            const strategy = this.getSamlStrategy(relayState.providerId);
            if (!strategy) {
                logger.warn('SAML callback received unknown provider', { providerId: relayState.providerId });
                res.redirect('/login?error=callback_failed');
                return;
            }

            const profile = await strategy.validateCallback(req.body);
            
            logger.info('SAML callback received', { body: req.body, sessionID: req.sessionID });

            if (!profile) {
                logger.warn('SAML authentication failed - no profile returned');
                res.redirect('/login?error=auth_failed');
                return;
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
    }

    /**
     * Handle the OpenID Connect authorization callback and establish the user session.
     * @param req - The incoming callback request containing the authorization response.
     * @param res - The Express response used to complete or reject authentication.
     * @returns A promise that resolves after the callback response is sent.
     */
    async oidcCallback(req: Request, res: Response): Promise<void> {
        try {
            await this.ensureInitialized();

            const state = req.query.state;
            if (typeof state !== 'string' || !req.session) {
                logger.warn('OpenID Connect callback received invalid state');
                res.redirect('/login?error=callback_failed');
                return;
            }

            const transactions = req.session.openIDAuthTransactions;
            const transaction = transactions?.[state];
            if (!transaction || Date.now() - transaction.createdAt > OPENID_TRANSACTION_TTL_MS) {
                logger.warn('OpenID Connect callback received unknown or expired state');
                res.redirect('/login?error=callback_failed');
                return;
            }

            delete transactions[state];
            if (Object.keys(transactions).length === 0) {
                req.session.openIDAuthTransactions = undefined;
            }
            await this.saveSession(req);

            const strategy = this.getOpenIDStrategy(transaction.providerId);
            if (!strategy) {
                logger.warn('OpenID Connect callback received unknown provider', {
                    providerId: transaction.providerId
                });
                res.redirect('/login?error=callback_failed');
                return;
            }

            const callbackParams = strategy.getCallbackParams(req);
            const claims = await strategy.validateCallback(callbackParams, {
                state,
                nonce: transaction.nonce,
                code_verifier: transaction.codeVerifier
            });
            const subject = claims.sub;
            if (typeof subject !== 'string' || subject.length === 0) {
                throw new Error('Validated OpenID Connect ID token did not contain a subject');
            }

            const rolesClaim = claims.roles;
            const roles = Array.isArray(rolesClaim)
                ? rolesClaim.filter((role): role is string => typeof role === 'string')
                : typeof rolesClaim === 'string' ? [rolesClaim] : [];
            const user: User = {
                nameID: subject,
                nameIDFormat: 'oidc',
                email: typeof claims.email === 'string' ? claims.email : undefined,
                displayName: typeof claims.name === 'string'
                    ? claims.name
                    : typeof claims.preferred_username === 'string'
                        ? claims.preferred_username
                        : undefined,
                firstName: typeof claims.given_name === 'string' ? claims.given_name : undefined,
                lastName: typeof claims.family_name === 'string' ? claims.family_name : undefined,
                attributes: claims,
                roles,
                providerId: transaction.providerId
            };

            req.session.user = user;
            await this.saveSession(req);
            logger.info('OpenID Connect authentication successful', {
                providerId: transaction.providerId,
                sessionID: req.sessionID
            });
            res.redirect(safeRedirectPath(transaction.returnUrl));
        } catch (error) {
            logger.error('Error in OpenID Connect callback', {
                error: error instanceof Error ? error.message : error
            });
            res.redirect('/login?error=callback_failed');
        }
    }

    /**
     * Return the current authenticated user's session information.
     * @param req - The incoming Express request containing the session.
     * @param res - The Express response used to return authentication state.
     */
    me(req: Request, res: Response): void {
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
    }

    /**
     * Destroy the local user session and redirect through SAML logout when applicable.
     * @param req - The incoming Express request containing the session to destroy.
     * @param res - The Express response used to redirect after logout.
     * @returns A promise that resolves after the logout response is sent.
     */
    async logout(req: Request, res: Response): Promise<void> {
        try {
            await this.ensureInitialized();
            const user = req.session?.user;

            // Destroy and await the local session before redirecting away from the application.
            await new Promise<void>((resolve, reject) => {
                if (!req.session) {
                    resolve();
                    return;
                }
                req.session.destroy(err => err ? reject(err) : resolve());
            });
            res.clearCookie('connect.sid', {
                path: '/',
                httpOnly: true,
                secure: process.env.NODE_ENV === 'production',
                sameSite: 'lax',
                domain: process.env.AUTH_COOKIE_DOMAIN || undefined
            });

            if (user) {
                const strategy = this.getSamlStrategy(user.providerId);
                if (strategy) {
                    const logoutUrl = await strategy.getLogoutUrl(user.nameID, user.nameIDFormat);
                    logger.info('User logged out, redirecting to SAML IdP logout', { email: user.email });
                    res.redirect(logoutUrl);
                    return;
                }
            }

            res.redirect('/');
        } catch (error) {
            logger.error('Error during logout', { error: error instanceof Error ? error.message : error });
            res.redirect('/');
        }
    }

    /**
     * Generate and return SAML metadata for the requested provider.
     * @param req - The incoming Express request containing the providerId query parameter.
     * @param res - The Express response used to send XML metadata or an error.
     * @returns A promise that resolves after the metadata response is sent.
     */
    async metadata(req: Request, res: Response): Promise<void> {
        try {
            await this.ensureInitialized();
            const strategy = this.getSamlStrategy(req.query.providerId);
            if (!strategy) {
                res.status(400).json({ error: 'Unknown or unsupported login provider' });
                return;
            }
            const metadata = await strategy.getMetadata();
            res.type('application/xml');
            res.send(metadata);
        } catch (error) {
            logger.error('Error generating SAML metadata', { error: error instanceof Error ? error.message : error });
            res.status(500).json({ error: 'Failed to generate metadata' });
        }
    }
}
