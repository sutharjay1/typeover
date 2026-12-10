// SPDX-License-Identifier: GPL-3.0-or-later
import {
  type Capture,
  type FontDescriptor,
  type FontStyle,
  findGoogleFontsEntry,
  isGenericFamilyKeyword,
  resolveFontTransfer,
  substituteFontFamily,
  type TypeRole,
} from '@typeover/core';
import { parseTypeoverMessage } from '../messaging/guards.js';
import type { FontGoogleStylesheet } from '../messaging/protocol.js';

export const MAX_IMPORTED_FACES = 8;

type Face = { family: string; weight: number; style: FontStyle };

export type PreparedFace = {
  role: TypeRole;
  sourceFamily: string;
  face: Face | null;
  substitute: boolean;
  fallback: boolean;
  fromCatalogue?: boolean;
};

export type PreparedCapture = {
  capture: Capture;
  stylesheets: string[];
  faces: PreparedFace[];
};

function folded(family: string): string {
  return family.trim().toLowerCase();
}

function selectDescriptor(capture: Capture, family: string, weight: number): FontDescriptor | null {
  const matches = capture.fonts.filter(
    (font) => !font.isIconFont && folded(font.family) === folded(family),
  );
  return (
    matches.find((font) => font.weight === weight && font.style === 'normal') ??
    matches.find((font) => font.style === 'normal') ??
    matches[0] ??
    null
  );
}

function findOpenFace(family: string, weight: number, substitute: boolean): Face | null {
  const entry = findGoogleFontsEntry(family);
  if (!entry || (!substitute && !entry.weights.includes(weight))) return null;
  const nearest = entry.weights.reduce((previous, candidate) =>
    Math.abs(previous - weight) <= Math.abs(candidate - weight) ? previous : candidate,
  );
  return { family: entry.family, weight: nearest, style: 'normal' };
}

export async function requestGoogleStylesheet(
  tabId: number,
  face: Face,
  originalUrl?: string,
): Promise<FontGoogleStylesheet | null> {
  try {
    const raw: unknown = await chrome.tabs.sendMessage(
      tabId,
      { type: 'font/google-request', ...face, ...(originalUrl ? { originalUrl } : {}) },
      { frameId: 0 },
    );
    const parsed = parseTypeoverMessage(raw);
    if (parsed.ok && parsed.value.type === 'font/google-response' && parsed.value.ok) {
      return parsed.value.stylesheet;
    }
  } catch {
    // The tab, site's connection policy, or provider can make the font unavailable.
  }
  return null;
}

export async function prepareCapture(
  capture: Capture,
  fetchStylesheet: (face: Face, originalUrl?: string) => Promise<FontGoogleStylesheet | null>,
  storeOriginal?: (fontId: string, role: TypeRole, base64: string) => Promise<boolean>,
): Promise<PreparedCapture> {
  const requests = new Map<string, Promise<FontGoogleStylesheet | null>>();
  const inlined = new Map<string, Promise<FontDescriptor | null>>();
  const stylesheets = new Set<string>();
  const roles = await Promise.all(
    capture.tokens.typography.map(async (token) => {
      const font = selectDescriptor(capture, token.family, token.weight);
      const outcome = font
        ? resolveFontTransfer({
            font: { ...font, weight: token.weight },
            bytes: {
              kind: 'unavailable',
              reason: 'the original font file was not verified for transfer',
            },
          }).outcome
        : substituteFontFamily(token.family);

      const substitute = outcome.kind === 'substitute';
      const openFamily = substitute ? outcome.substituteFamily : token.family;
      const eligible =
        substitute ||
        outcome.kind === 'google-fonts' ||
        (font?.origin === 'google' && font.commercial === null) ||
        (!font && findGoogleFontsEntry(token.family) !== null);
      const face = eligible ? findOpenFace(openFamily, token.weight, substitute) : null;

      const originalUrl =
        !substitute &&
        font?.origin === 'google' &&
        face?.weight === font.weight &&
        font.style === face.style
          ? (font.sourceUrl ?? undefined)
          : undefined;
      let sheet: FontGoogleStylesheet | null = null;
      let inline: FontDescriptor | null = null;
      if (face) {
        const key = JSON.stringify([face, originalUrl]);
        let request = requests.get(key);
        if (!request && requests.size < MAX_IMPORTED_FACES) {
          request = fetchStylesheet(face, originalUrl);
          requests.set(key, request);
        }
        sheet = (await request) ?? null;
        if (font && originalUrl && sheet?.originalBase64 && storeOriginal) {
          let stored = inlined.get(key);
          if (!stored) {
            const original: FontDescriptor = {
              ...font,
              id: crypto.randomUUID(),
              transfer: { kind: 'bytes' },
            };
            stored = storeOriginal(original.id, token.role, sheet.originalBase64).then((ok) =>
              ok ? original : null,
            );
            inlined.set(key, stored);
          }
          inline = await stored;
        }
      }

      if (sheet && !inline) stylesheets.add(sheet.css);
      // An inaccessible stylesheet is not evidence that a named face is
      // installed locally. Only a known system descriptor or a CSS generic
      // is safe to use without an imported face.
      const native = font?.origin === 'system' || isGenericFamilyKeyword(token.family);
      const fallback = sheet === null && (eligible || !native);
      const stack =
        sheet && substitute && face
          ? [face.family, ...token.stack.filter((family) => folded(family) !== folded(face.family))]
          : token.stack;
      return {
        inline,
        token: { ...token, stack },
        plan: {
          role: token.role,
          sourceFamily: token.family,
          face: sheet ? face : null,
          substitute: sheet !== null && substitute,
          fallback,
          ...(sheet && !inline && !substitute ? { fromCatalogue: true } : {}),
        } satisfies PreparedFace,
      };
    }),
  );

  const assets = new Map<string, FontDescriptor>();
  for (const { inline } of roles) {
    if (inline) assets.set(inline.id, inline);
  }
  return {
    capture: {
      ...capture,
      fonts: [...capture.fonts, ...assets.values()],
      tokens: { ...capture.tokens, typography: roles.map(({ token }) => token) },
    },
    stylesheets: [...stylesheets],
    faces: roles.map(({ plan }) => plan),
  };
}

/**
 * Probe matched imported faces, using one representative text sample.
 * Generic and locally installed stacks aren't observable through FontFaceSet.
 */
export async function probeImportedFaces(faces: Face[]): Promise<boolean[]> {
  return Promise.all(
    faces.map(async ({ family, weight, style }) => {
      const declaration = `${style} ${weight} 16px ${JSON.stringify(family)}`;
      try {
        const matches = await Promise.race([
          document.fonts.load(declaration, 'Typeover'),
          new Promise<FontFace[]>((resolve) => setTimeout(() => resolve([]), 1400)),
        ]);
        return matches.some((face) => face.status === 'loaded');
      } catch {
        return false;
      }
    }),
  );
}

export async function describePreviewFonts(
  tabId: number,
  plans: PreparedFace[],
): Promise<{ notice: string; unavailable: TypeRole[] }> {
  const faces = plans.flatMap((plan) => (plan.face ? [plan.face] : []));
  let loaded: boolean[] = [];
  if (faces.length > 0) {
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        func: probeImportedFaces,
        args: [faces],
      });
      loaded = results[0]?.result ?? [];
    } catch {
      // Page navigation, host policy, or loss of the action grant can interrupt verification.
    }
  }

  const notes = new Set<string>();
  const unavailable: TypeRole[] = [];
  let index = 0;
  for (const plan of plans) {
    if (!plan.face) {
      if (plan.fallback) notes.add(`Fallback for ${plan.sourceFamily}`);
      continue;
    }
    const verified = loaded[index++] === true;
    if (!verified) {
      notes.add(`Fallback for ${plan.sourceFamily}`);
      unavailable.push(plan.role);
    } else if (plan.substitute) {
      notes.add(`Substitute: ${plan.face.family} for ${plan.sourceFamily}`);
    } else {
      notes.add(`${plan.fromCatalogue ? 'Google Fonts' : 'Loaded'} ${plan.face.family}`);
    }
  }
  return {
    notice: [...notes].join(' · ') || 'Using the fonts available on this device.',
    unavailable,
  };
}
