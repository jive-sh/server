/**
 * An organization's own server as `organization-access-token.test.ts` stands one up: it trusts this server's tokens
 * through `customJwt` the way an organization's `auth.config.ts` does, with the audience the test chooses per push.
 */
export default {
  providers: [
    {
      type: "customJwt",
      issuer: process.env.JIVE_TOKEN_ISSUER!,
      jwks: process.env.JIVE_JWKS_URL!,
      algorithm: "ES256",
      applicationID: process.env.ACCEPTED_AUDIENCE!,
    },
  ],
};
