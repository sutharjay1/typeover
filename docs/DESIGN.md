# Design

Typeover uses Mintlify’s [Mentha design system](https://www.mintlify.design/) as the visual reference for its extension popup and project site. The layouts are Typeover’s own. They use Mentha’s 4px spacing scale, neutral surfaces, dark primary controls, 6px control radii, and a green keyboard focus ring.

## Typography and color

Typeover bundles Inter under the SIL Open Font License, so the UI can render offline in both browser packages. The site uses Georgia in its editorial specimen and its italic headline. Interfaces use the system light or dark color preference. The specimen keeps a stable page surface so the type changes can be compared easily.

## Popup states

| State | Main action |
| --- | --- |
| Nothing captured | **Copy** on the active supported page. |
| Capture available | **Apply** on another tab or **Copy** a new reference. |
| Preview applied | **Revert** on the current tab. |
| Browser-restricted page | Explain where Typeover can run and disable page actions. |
| Busy or failed action | Keep the button positions steady and explain what happened below the specimen. |

Font names shown in the summary come from the capture. The preview status reports what Typeover can confirm about the destination.

## Portfolio specimen

The project page offers Original, Editorial, and Modern appearances for the same sample content. It changes typography through accessible radio controls and runs without a backend or client JavaScript. The installation section explains how to try each browser build.
