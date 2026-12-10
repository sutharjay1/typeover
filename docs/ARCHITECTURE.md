# Architecture

Typeover is a WebExtension for Chrome and Firefox. `@typeover/core` parses captures, samples and clusters typography, identifies font sources, and builds preview styles. The extension owns browser permissions, messaging, font requests, and session storage.

## Entry points

| Surface | Responsibility |
| --- | --- |
| `entrypoints/popup/` | Shows the active tab, latest capture, actions, and feedback. Sends typed requests to the background entry point. |
| `entrypoints/background.ts` | Runs as a service worker in Chrome and a nonpersistent background page in Firefox. Registers listeners synchronously and owns the latest capture and applied stylesheet records. |
| `entrypoints/capture-content.ts` | Unlisted script injected in the active tab’s top document when Copy or Apply needs it. Reads page styles and responds to the validated capture, font, and target-scan requests. |
| `apps/web` | Static project page and interactive specimen, independent of the browser APIs. |

## Copy

The action grants temporary access to the active tab. The background asks the injected content script to sample computed styles, derive the scale, find font faces, and exclude icon fonts. The latest valid capture replaces the previous one in session storage. The capture stays available after closing the source tab.

Typeover prepares eligible open web fonts and may look up an approved substitute. It keeps prepared assets in browser session storage. Requests go directly through the browser. The source origin and typography values are sufficient for the popup; it does not persist page text.

## Apply

The background scans the destination for icon fonts, builds a stylesheet from typed values and validated font rules, and inserts it through the scripting API. It records the exact stylesheet, stylesheet origin, and target document identity for teardown. When a face is unavailable, the workflow can preserve the destination family while still previewing size, weight, and spacing. The popup reports when the browser cannot verify a face or the page restricts its use.

The target can still block font requests using `font-src`, and metrics can affect layout. The [CSP experiments](./spikes/2026-09-font-src-csp.md) explain the difference between injecting rules and painting a particular face.

## Revert

Revert removes the recorded stylesheet using the same scripting origin. Chrome or Firefox can suspend the background entry point without losing the session record. Each toolbar preview is keyed to its document. Navigating away leaves its session record available if the browser restores that document from history. Closing the tab releases its document records.

The production toolbar workflow keeps actions in the popup. The metadata library and token export proposed in the original [spec](../SPEC.md) are roadmap features.
