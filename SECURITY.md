# Security Policy

## Supported versions

Typeover has not yet shipped a first release. Once it does, only the latest published
release (Chrome Web Store listing, or latest tagged GitHub Release) is supported with
security fixes. There is no long-term-support branch.

## Reporting a vulnerability

**Please do not open a public GitHub issue for a security vulnerability.**

Report it privately through **GitHub Security Advisories**, which is the right channel for
this repository:

1. Go to the repository's **Security** tab → **Report a vulnerability**, or use the direct
   link: [github.com/sutharjay1/typeover/security/advisories/new](https://github.com/sutharjay1/typeover/security/advisories/new).
2. Describe the issue: what it is, how to reproduce it, and the impact you believe it has.
   Include a proof-of-concept page or captured/applied styles if the report involves the
   CSS-injection surface described below.

If you can't use GitHub Security Advisories (for example, private-repository access is a
blocker before the repository opens up), you may instead contact the maintainer directly
via their GitHub profile, [@sutharjay1](https://github.com/sutharjay1).

### What we consider in scope

- The extension's capture and apply pipeline (`packages/core`) — CSS/font-value injection,
  font-byte validation and encoding.
- The extension shell (`apps/extension`) — messaging between popup, background worker, and
  content script; storage handling; permissions.
- The landing/legal site (`apps/web`), if the issue involves serving misleading legal or
  privacy content.

### What's out of scope

- Vulnerabilities that require a compromised or malicious browser extension already
  installed with elevated permissions.
- Denial-of-service against your own local browser instance.
- Issues that only reproduce in a browser configuration Typeover doesn't target (browsers
  other than Chrome/Chromium during the current development phase).

## Response expectations

This is a small, early-stage open-source project maintained outside full-time hours. As a
target, not a guarantee:

- **Acknowledgement** within 5 business days.
- **Initial assessment** (in scope or not, rough severity) within 10 business days.
- **Fix or mitigation timeline** communicated once assessed, prioritized by severity.

You'll be credited in the fix's release notes and/or the advisory, unless you ask not to be.

## The severe case: cross-origin CSS injection

The most serious class of vulnerability this project's design has to guard against is
**cross-origin CSS injection**: Typeover reads typography values (family names, sizes,
weights) from a page you explicitly capture, and later writes CSS built from those values
into a *different* page you explicitly apply it to. If an attacker-controlled string from
the source page could escape the generated stylesheet's rule and inject arbitrary CSS into
the target page, that's a genuine cross-origin escalation — sufficient for request forgery,
layout spoofing, or exfiltrating information expressible through CSS selectors, on an
origin the attacker doesn't control.

The mitigations for this — a fixed property whitelist, typed value serializers that never
string-interpolate untrusted values, and font-byte validation via magic-number sniffing
before any bytes are encoded as a `data:` URI — are described in the [Technical
Design](./docs/superpowers/specs/2026-09-03-typeover-design.md), §7.1 ("CSS injection is
the product's one real vulnerability class") and §8 ("Security model"). This document
doesn't restate those details; if you're evaluating whether a report in this area is
already covered, read those two sections first.

If you find a way to make a captured value escape the whitelist/serializer path described
there and land as literal, unescaped CSS or an unvalidated font payload in the target page,
that's exactly the report we want — please report it privately as above rather than as a
public issue or PR.
