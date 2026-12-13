# Security

Typeover asks for temporary access when you use it on a tab. It runs with the browser’s built-in extension APIs and does not request access to every site.

## Session storage

Typeover keeps the latest capture, prepared font assets, and the stylesheet needed for Revert in browser session storage.

## Font requests

When an eligible font is needed, requests go directly to the public font provider. Typeover validates the font responses and respects the destination page’s content security policy.

## Report a vulnerability

If you discover a vulnerability, follow the [security reporting policy](https://github.com/sutharjay1/typeover/blob/main/SECURITY.md).
