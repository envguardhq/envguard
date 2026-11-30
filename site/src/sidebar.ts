/** Docs sidebar, order follows the spec's docs tree. Also the page order of llms.txt and llms-full.txt (src/lib/markdown.ts). */
export const SIDEBAR = [
  {
    label: 'Getting started',
    items: [
      { label: 'Introduction', slug: 'docs' },
      'docs/getting-started/installation',
      'docs/getting-started/quick-start',
      'docs/getting-started/existing-project',
    ],
  },
  {
    label: 'Guides',
    items: [
      'docs/guides/deploy',
      'docs/guides/ssh',
      'docs/guides/local-ui',
      'docs/guides/self-hosting',
      'docs/guides/keycloak-sso',
      'docs/guides/vault',
      'docs/guides/send',
      'docs/guides/typescript',
      'docs/guides/ai-agents',
    ],
  },
  {
    label: 'Reference',
    items: [
      'docs/reference/schema',
      'docs/reference/manifest',
      'docs/reference/envguardrc',
      'docs/reference/cli',
      'docs/reference/exit-codes',
    ],
  },
  {
    // Runnable ones are checked against the real CLI by scripts/check-examples.mjs (pnpm examples).
    label: 'Examples',
    items: [
      'docs/examples/shop-backend',
      'docs/examples/rename',
      'docs/examples/remove',
      'docs/examples/generate-secrets',
      'docs/examples/per-environment',
      'docs/examples/vault-source',
      'docs/examples/ssh-deploy',
      'docs/examples/github-actions',
      'docs/examples/gitlab-ci',
      'docs/examples/docker-compose',
      'docs/examples/answers-ci',
      'docs/examples/json-check',
    ],
  },
  {
    label: 'Enterprise',
    items: [
      { label: 'Overview & licensing', slug: 'docs/enterprise' },
      'docs/enterprise/sso',
      'docs/enterprise/scim',
      'docs/enterprise/approvals',
      'docs/enterprise/audit-export',
      'docs/enterprise/device-login',
    ],
  },
];
