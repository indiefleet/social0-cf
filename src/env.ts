export type Env = {
  DB: D1Database;
  MEDIA: R2Bucket;
  DELIVERY: DurableObjectNamespace;
  ASSETS: Fetcher;
  /** Password for the single admin login. */
  ADMIN_PASSWORD: string;
  /** Any long random string. Encrypts tokens and app keys at rest, signs cookies and media URLs. */
  ENCRYPTION_KEY: string;
  /** Set to "false" to hide the small "Use social0.app" link. */
  SHOW_SOCIAL0_LINK?: string;
};
