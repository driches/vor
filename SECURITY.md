# Security Policy

Thanks for helping keep this project and its users safe.

## Supported versions

| Version | Supported |
|---|---|
| `v0.x` (current) | Supported |
| `< v0.1` | Unsupported |

Once `v1.0.0` ships, the previous major will receive security fixes for six months.

## Reporting a vulnerability

**Please do not open a public issue.**

Use **[GitHub Security Advisories](https://github.com/driches/vor/security/advisories/new)** — this is the only supported channel, and it lets us collaborate on a fix privately and coordinate disclosure. There is no email fallback.

### What to include

- A description of the issue and its impact.
- Steps to reproduce, or a proof-of-concept if you have one.
- The version of the action and (if relevant) the model and provider used.
- Whether the issue is already public somewhere.

### What's in scope

This action runs inside `actions/runner` with access to:
- `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, and/or `OLLAMA_API_KEY` (depending on the resolved provider)
- `GITHUB_TOKEN` (defaults to the workflow token with `pull-requests: write`)
- The full PR diff and any files the agent reads via `read_file_at_ref` / `read_repo_context_file`

The local dashboard (`vor dashboard`) and Streamable HTTP MCP server (`vor mcp --transport http`) are also in scope, including authentication, Host/Origin validation, CSRF protection, path confinement, and HTTP security headers.

Anything that could leak those secrets, escalate the token's permissions, exfiltrate repo contents to an unintended destination, or cause the agent to perform a destructive action on the repo is in scope. So is anything that could trick the agent into executing untrusted PR content as instructions (prompt injection via diff or context files) in a way that causes one of the above.

### What's out of scope

- Issues in `@anthropic-ai/sdk`, `openai`, `@octokit/*`, or other dependencies — please report those upstream. We'll bump versions promptly once a fix is released.
- Issues that require an attacker to already have write access to the repo running the action.
- Review-quality issues (the agent missed something, or flagged something wrong) — those belong in the [review-quality template](https://github.com/driches/vor/issues/new?template=review_quality.yml).

## Response

Best effort:
- **Acknowledgment** within 5 business days.
- **Initial assessment** within 10 business days.
- **Fix or mitigation timeline** communicated after assessment.

We'll credit reporters in the changelog and advisory unless they prefer to remain anonymous.
