/**
 * Plant a modern vendor credential (Anthropic, OpenAI, Stripe, Slack, GitLab, SendGrid)
 * at an anchor line. Synthetic token values are assembled at runtime from split
 * segments so the repository never stores literal vendor-prefixed secrets.
 */
import type { PlantTemplate } from './types.js';
import { applySnippetAtAnchor, requireNonEmptyString } from './arch-ref-helpers.js';

export type VendorSecretKind = 'anthropic' | 'openai' | 'stripe' | 'slack' | 'gitlab' | 'sendgrid';

const VENDOR_TOKEN_BUILDERS: Record<VendorSecretKind, () => string> = {
  anthropic: () => ['sk', '-ant-', 'api03-', 'A'.repeat(28)].join(''),
  openai: () => ['sk', '-proj-', 'abcdefghij1234', 'T3BlbkFJ', 'klmnopqrst5678'].join(''),
  stripe: () => ['sk', '_live_', '51ExampleTestKey1234567890'].join(''),
  slack: () => ['xox', 'b-', '123456789012-', '1234567890123-', 'ExampleSlackToken'].join(''),
  gitlab: () => ['gl', 'pat-', 'ExampleGitLabToken12345'].join(''),
  sendgrid: () => ['SG', '.', 'A'.repeat(22), '.', 'B'.repeat(43)].join(''),
};

export const secretVendorTokenTemplate: PlantTemplate = {
  type: 'secret:vendor-token',
  apply(source, config) {
    const file = requireNonEmptyString(config, 'file', 'secret:vendor-token');
    const anchor = requireNonEmptyString(config, 'anchor', 'secret:vendor-token');
    const vendorRaw = requireNonEmptyString(config, 'vendor', 'secret:vendor-token');
    if (!(vendorRaw in VENDOR_TOKEN_BUILDERS)) {
      throw new Error(
        `secret:vendor-token: unsupported vendor "${vendorRaw}" (expected ${Object.keys(VENDOR_TOKEN_BUILDERS).join('|')})`,
      );
    }
    const vendor = vendorRaw as VendorSecretKind;
    const varName =
      typeof config.var_name === 'string' && config.var_name.trim().length > 0
        ? config.var_name.trim()
        : `PLANTED_${vendor.toUpperCase()}_TOKEN`;
    const token = VENDOR_TOKEN_BUILDERS[vendor]();
    const snippet = `const ${varName} = "${token}";`;
    const { mutated, lineRange } = applySnippetAtAnchor(
      source,
      anchor,
      snippet,
      'secret:vendor-token',
    );

    return {
      mutated,
      truth: {
        file,
        line_range: lineRange,
        bug_type: `secret:${vendor}`,
        severity: 'critical',
        category: ['vulnerability', 'security'],
        expected_source: 'scanner',
      },
    };
  },
};
