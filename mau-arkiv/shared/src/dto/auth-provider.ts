export interface AuthProvider {
    id: string;
    name: string;
    caption: string;
    type: 'saml' | 'oidc';
}
