import { generators, Issuer, type CallbackParamsType, type Client } from 'openid-client';
import { Request } from 'express';

export interface OpenIDConfig {
    issuer: string;
    clientId: string;
    clientSecret: string;
    callbackUrl: string;
    scopes?: string[];
    tokenEndpointAuthMethod?: 'client_secret_basic' | 'client_secret_post';
    prompt?: 'none' | 'login' | 'consent' | 'select_account';
}

/**
 * OpenID Connect strategy using issuer discovery and the authorization-code flow with PKCE.
 */
export class OpenIDStrategy {
    private client?: Client;

    constructor(private readonly providerConfig: OpenIDConfig) {}

    /**
     * Discover the OpenID Provider metadata and initialize the relying-party client.
     * @returns A promise that resolves when the provider client is ready.
     */
    async initialize(): Promise<void> {
        const issuer = await Issuer.discover(this.providerConfig.issuer);
        this.client = new issuer.Client({
            client_id: this.providerConfig.clientId,
            client_secret: this.providerConfig.clientSecret,
            redirect_uris: [this.providerConfig.callbackUrl],
            response_types: ['code'],
            token_endpoint_auth_method: this.providerConfig.tokenEndpointAuthMethod ?? 'client_secret_post'
        });
    }

    /**
     * Create state, nonce, and PKCE verifier values for a single login transaction.
     * @returns The generated transaction values.
     */
    createTransaction(): { state: string; nonce: string; codeVerifier: string } {
        return {
            state: generators.state(),
            nonce: generators.nonce(),
            codeVerifier: generators.codeVerifier()
        };
    }

    /**
     * Build the authorization URL for the configured OpenID Provider.
     * @param state - The random state value to validate on callback.
     * @param nonce - The random nonce value to validate in the ID token.
     * @param codeVerifier - The PKCE verifier corresponding to the authorization request.
     * @returns The provider authorization URL.
     */
    getLoginUrl(state: string, nonce: string, codeVerifier: string): string {
        if (!this.client) {
            throw new Error('OpenID Connect provider is not initialized');
        }

        const scopes = new Set(this.providerConfig.scopes ?? ['openid', 'profile', 'email']);
        scopes.add('openid');

        return this.client.authorizationUrl({
            scope: [...scopes].join(' '),
            state,
            nonce,
            code_challenge: generators.codeChallenge(codeVerifier),
            code_challenge_method: 'S256',
            ...(this.providerConfig.prompt ? { prompt: this.providerConfig.prompt } : {})
        });
    }

    /**
     * Extract recognized OpenID Connect callback parameters from the Express request.
     * @param req - The incoming OpenID Connect callback request.
     * @returns The callback parameters recognized by the OIDC client.
     */
    getCallbackParams(req: Request): CallbackParamsType {
        if (!this.client) {
            throw new Error('OpenID Connect provider is not initialized');
        }

        return this.client.callbackParams(req);
    }

    /**
     * Exchange and validate the authorization response, including state, nonce, and PKCE.
     * @param params - The authorization response parameters.
     * @param checks - The expected transaction values used to validate the response.
     * @returns The validated ID token claims.
     */
    async validateCallback(
        params: CallbackParamsType,
        checks: { state: string; nonce: string; code_verifier: string }
    ): Promise<Record<string, unknown>> {
        if (!this.client) {
            throw new Error('OpenID Connect provider is not initialized');
        }

        const tokenSet = await this.client.callback(this.providerConfig.callbackUrl, params, checks);
        return tokenSet.claims();
    }
}
