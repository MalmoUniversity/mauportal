# OpenID Connect authentication setup

The backend supports SAML and OpenID Connect providers in the `authProviders` array. The login page displays either provider using its configured `caption`.

## Provider configuration

Add an entry like this to `backend/config/local.json` (replace the placeholders with the values from your identity provider):

```json
{
  "id": "entra-id",
  "name": "Microsoft Entra ID",
  "caption": "Log in with your work account",
  "type": "oidc",
  "config": {
    "issuer": "https://login.microsoftonline.com/<tenant-id>/v2.0",
    "clientId": "<application-client-id>",
    "clientSecret": "<application-client-secret>",
    "callbackUrl": "https://<your-host>/api/auth/oidc/callback",
    "scopes": ["openid", "profile", "email"],
    "tokenEndpointAuthMethod": "client_secret_post",
    "prompt": "login"
  }
}
```

For Entra ID, use the tenant ID or tenant domain in the issuer URL. For another OpenID Connect provider, set `issuer` to its issuer identifier; the backend discovers its endpoints from the provider's OpenID configuration document.

Do not commit real client secrets. Keep local credentials in an ignored configuration file or supply them through your deployment's secret-management process.

## Identity-provider registration

Register the callback URL exactly as configured in `callbackUrl` as a Web redirect URI in the identity provider. The backend uses the authorization-code flow with PKCE and validates the callback state, ID-token nonce, and token signature. The callback route is:

```text
GET /api/auth/oidc/callback
```

The optional `prompt` setting controls the authorization request. Set it to `login` to require credential entry instead of using the IdP browser SSO session. Omitting it preserves normal IdP SSO behavior.

In production, set `AUTH_COOKIE_DOMAIN` when the application session cookie should belong to a specific parent domain. This is also used when clearing the cookie during logout.

The client must be permitted to request the configured scopes. The default scopes are `openid`, `profile`, and `email`. The backend maps `sub`, `email`, `name` (falling back to `preferred_username`), `given_name`, and `family_name` into the user session. A string or string-array `roles` claim is copied to the session roles used by access checks.

OIDC logout destroys only the local application session, clears the session cookie, and redirects to `/login`. It does not end the user's identity-provider session. SAML callback, logout, and metadata behavior remain unchanged.
