/**
 * Provider-shaped fake secrets, assembled at run time.
 *
 * GitHub push protection reads every changed file of every pushed commit, and one
 * hit refuses the whole branch push (MAM-33). No line here matches a provider
 * secret pattern: each value is split into fragments that only join at run time.
 * Never write such a value as one literal in a tracked file, a comment or a commit message.
 */
const join = (...parts: string[]): string => parts.join('');

export const fakeSecrets = {
  /** GitHub fine-grained token shape. */
  githubPat: (): string => join('github', '_pat_', '11ABCDEFG0123456789abcdef_XYZ9876543210'),
  /** GitHub classic token shape with the given body (20+ alphanumerics). */
  githubClassic: (body = '1234567890abcdefghijklmno'): string => join('gh', 'p_', body),
  /** AWS access key id shape (the AWS documentation example). */
  awsAccessKeyId: (): string => join('AK', 'IA', 'IOSFODNN7EXAMPLE'),
  /** Google API key shape. */
  googleApiKey: (): string => join('AI', 'za', 'SyD-1234567890abcdefGHIJKLMNOPQRSTU'),
  /** Stripe live secret key shape. */
  stripeSecretLive: (): string => join('sk', '_live_', '51H8abcDEF0123456789xyz'),
  /** Stripe live restricted key shape. */
  stripeRestrictedLive: (): string => join('rk', '_live_', '99ZyxWVU9876543210abcd'),
  /** Hugging Face token shape. */
  huggingFace: (): string => join('hf', '_', 'abcdefghijklmnopqrstuvwxyz012345'),
  /** Slack incoming webhook shape with the Slack documentation placeholder ids. */
  slackWebhook: (): string =>
    join('https://hooks.', 'slack.com/', 'services/', 'T00000000/B00000000/', 'X'.repeat(24)),
  /** PEM RSA private key block shape. */
  pemPrivateKey: (): string =>
    join(
      '-----BEGIN RSA ', 'PRIVATE KEY-----\n',
      'MIIEpAIBAAKCAQEA0123456789abcdef\n',
      '-----END RSA ', 'PRIVATE KEY-----',
    ),
  /** Anthropic API key shape with the given body (12+ characters). */
  anthropic: (body: string): string => join('sk', '-ant-', body),
};
