// Source of truth: README.md → Editions. Change both together.
// test/editions.test.ts fails when COMPARE or ROADMAP drift from the README.
import { CONTACT_URL, withBase } from '../config.ts';

/** true = included, false = not included, string = included with this scope. */
export type Cell = boolean | string;

export const COMPARE: { feature: string; community: Cell; enterprise: Cell }[] = [
  { feature: 'Deployment', community: 'Self-hosted', enterprise: 'Self-hosted or managed cloud' },
  { feature: 'Full CLI, local UI, check / sync / diff', community: true, enterprise: true },
  { feature: 'Server, web UI, manifest registry, snapshots', community: true, enterprise: true },
  { feature: 'Vault with versions and rollback, Send', community: true, enterprise: true },
  { feature: 'Local accounts, 2FA (TOTP, passkeys), enforceable 2FA', community: true, enterprise: true },
  { feature: 'Clients: group projects per customer (client/project names)', community: true, enterprise: true },
  { feature: 'Roles: Admin · Maintainer · Operator · Viewer', community: 'global', enterprise: 'per client, project & environment' },
  { feature: 'Audit log', community: 'last 90 days', enterprise: 'unlimited + export to SIEM (signed webhook)' },
  {
    feature: 'SSO via OIDC (Keycloak, Entra ID, Google, Okta, authentik), group → role mapping, enforced SSO',
    community: false,
    enterprise: true,
  },
  { feature: 'SCIM 2.0 user provisioning and deprovisioning', community: false, enterprise: true },
  { feature: 'Four-eyes approvals for vault changes and releases to protected environments', community: false, enterprise: true },
  { feature: 'envguard login via the IdP device flow', community: false, enterprise: true },
  { feature: 'Vault root key wrapped by AWS KMS or HashiCorp Vault / OpenBao Transit', community: false, enterprise: true },
  { feature: 'LTS branch with security fixes, support with SLA', community: false, enterprise: true },
];

export const ROADMAP: string[] = [
  'organisation-wide schema policies',
  'just-in-time access and break-glass',
  'access reviews and audit evidence',
  'tamper-evident audit',
  'fleet-wide drift alerts (Slack, Teams, PagerDuty)',
  'separate organisations per installation (own SSO, vault and audit)',
  'Send policies',
  'audit export over syslog',
  'SAML 2.0',
  'HA and offline installation bundle',
];

export const PLANS: {
  id: 'community' | 'enterprise';
  name: string;
  price: string;
  blurb: string;
  points: string[];
  cta: { label: string; href: string };
}[] = [
  {
    id: 'community',
    name: 'Community',
    price: 'Free',
    blurb: 'Everything a developer needs to use EnvGuard well.',
    points: [
      'AGPL-3.0',
      'Self-hosted',
      'Full CLI and local UI',
      'Server, web UI and manifest registry',
      'Vault and Send',
      'Local accounts with 2FA (TOTP, passkeys)',
    ],
    cta: { label: 'Get started', href: withBase('/docs/getting-started/quick-start/') },
  },
  {
    id: 'enterprise',
    name: 'Enterprise',
    price: 'Contact us',
    blurb: 'Subscription. Adds what security, compliance and platform teams ask for.',
    points: [
      'Self-hosted, or managed cloud on request',
      'Everything in Community',
      'SSO via OIDC and SCIM provisioning',
      'Four-eyes approvals',
      'Roles per client, project and environment',
      'Unlimited audit log with SIEM export',
      'Free for development and testing',
      'Trial licence on request',
    ],
    cta: { label: 'Contact us', href: CONTACT_URL },
  },
];
