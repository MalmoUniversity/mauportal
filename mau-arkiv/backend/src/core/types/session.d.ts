import 'express-session';
import { User } from './user.types';

export interface OpenIDAuthTransaction {
    providerId: string;
    returnUrl: string;
    nonce: string;
    codeVerifier: string;
    createdAt: number;
}

declare module 'express-session' {
    interface SessionData {
        user?: User;
        openIDAuthTransactions?: Record<string, OpenIDAuthTransaction>;
    }
}
