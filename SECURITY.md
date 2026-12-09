# Security policy

## Reporting a vulnerability

**Please don't report security problems in public issues.**

Report them privately through GitHub instead:

1. Go to the [**Security** tab](https://github.com/pretius/pretius-ords-cf-proxy/security) of this repository.
2. Click **Report a vulnerability**.
3. Describe what you found, how to reproduce it, and what an attacker could do with it.

Only the maintainers can see your report. We'll acknowledge it, keep you updated while we work on a fix, and credit you when it's released, unless you'd rather stay anonymous.

## What's in scope

Problems in this project's code and default configuration, for example:

- requests reaching a host other than your `ORIGIN_HOST` (open proxy)
- ways past `BLOCK_PATHS`
- private responses being cached or served to the wrong visitor
- your Oracle hostname or session data leaking where the README says it doesn't
- weakened protection against cross-site request forgery

## What's not in scope

- **Oracle APEX, ORDS or Autonomous Database themselves.** Report those to [Oracle](https://www.oracle.com/corporate/security-practices/assurance/vulnerability/reporting.html).
- **Cloudflare Workers.** Report those to [Cloudflare](https://www.cloudflare.com/disclosure/).
- **Limitations already documented** in the README's [Known issues](README.md#known-issues) and [Security notes](README.md#security-notes), such as admin tools staying reachable on the `oraclecloudapps.com` address.

## Supported versions

Fixes go into the latest version only. Keep your copy up to date to get them.
