#!/usr/bin/env node
// SPDX-License-Identifier: GPL-3.0-or-later
// Generates the TrueType fixture fonts M4-3's icon-preservation e2e suite
// needs (tests/fixtures/assets/typeover-icon-*.ttf, typeover-body-face.ttf).
//
// ---------------------------------------------------------------------------
// Why this script has to exist
// ---------------------------------------------------------------------------
//
// M4-3's acceptance criterion is "renders zero tofu glyphs", which is a claim
// about PAINTED PIXELS, not about a computed `font-family` string. Asserting it
// requires a page where an icon codepoint really does have a glyph, so that a
// failure to preserve the icon family really does produce a notdef. The
// existing fixture (tests/fixtures/icon-fonts/) deliberately registers no
// glyph coverage at all — its comments say so — which makes it perfect for
// testing DETECTION and useless for testing RENDERING: every icon codepoint on
// it is already tofu before anything is applied.
//
// Font Awesome and Material Symbols cannot be committed here (non-free
// redistribution; see FONT-LICENSING.md and the note in
// tests/fixtures/icon-fonts/index.html), and this repo's harness is required to
// work offline, so the fonts are SYNTHESISED. They are first-party files under
// the repo's own licence with no third-party bytes in them.
//
// ---------------------------------------------------------------------------
// What makes these fonts a rendering ORACLE rather than just "a font"
// ---------------------------------------------------------------------------
//
// Every glyph is a plain rectangle — the shape is irrelevant. What matters is
// the ADVANCE WIDTH, which is deliberately distinctive per codepoint group and
// deliberately different between the icon faces and the body face. A test can
// therefore measure `range.getBoundingClientRect().width / computedFontSize`
// and read off WHICH FACE painted a character, with no reference to any
// computed `font-family` string:
//
//   0.611em  →  U+F015 painted by the icon SOLID face
//   0.733em  →  U+E8B8 painted by the icon SOLID face
//   0.859em  →  U+E900-U+E90B painted by the icon SOLID face
//   0.850em  →  an ASCII letter painted by either icon face
//   0.500em  →  any character painted by the body face
//
// The solid face is the only one of the three with PUA coverage. So a PUA
// codepoint that measures anything other than its designed advance was painted
// by something else — a notdef box from the body face, or whatever the
// platform's last-resort fallback supplies. That is the tofu detector, and
// unlike `document.fonts.check()` (which answers `true` for a family that was
// never declared — M3-5's spike note) it cannot be satisfied by a face that is
// not actually rendering the character.
//
// ---------------------------------------------------------------------------
// Regenerating
// ---------------------------------------------------------------------------
//
//   node scripts/make-icon-test-fonts.mjs
//
// Output is byte-deterministic (fixed `head.created`/`modified` timestamps, no
// randomness), so re-running it on an unchanged script produces an unchanged
// file and `git status` stays clean. The outputs are committed because the e2e
// suite must not depend on a generation step, exactly as the existing
// tests/fixtures/assets/*.woff2 are.
//
// Uses only Node built-ins. No font library, and none is added to the repo.

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = fileURLToPath(new URL('.', import.meta.url));
const ASSETS_DIR = join(here, '..', 'tests', 'fixtures', 'assets');

const UNITS_PER_EM = 1000;
const ASCENDER = 800;
const DESCENDER = -200;

// ---------------------------------------------------------------------------
// Byte-writing helpers
// ---------------------------------------------------------------------------

/** @param {number[]} out @param {number} value */
function u8(out, value) {
  out.push(value & 0xff);
}

/** @param {number[]} out @param {number} value */
function u16(out, value) {
  out.push((value >> 8) & 0xff, value & 0xff);
}

/** @param {number[]} out @param {number} value */
function i16(out, value) {
  u16(out, value < 0 ? value + 0x10000 : value);
}

/** @param {number[]} out @param {number} value */
function u32(out, value) {
  out.push((value >>> 24) & 0xff, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff);
}

/** @param {number[]} out @param {string} tag */
function tag(out, tagText) {
  for (const character of tagText) u8(out, character.charCodeAt(0));
}

/** @param {number[]} bytes @returns {Buffer} */
function toBuffer(bytes) {
  return Buffer.from(Uint8Array.from(bytes));
}

/**
 * The sfnt table checksum: the sum of the table's big-endian uint32s, with the
 * table zero-padded to a 4-byte boundary, truncated to 32 bits.
 * @param {Buffer} table
 */
function checksum(table) {
  let sum = 0;
  const padded =
    table.length % 4 === 0 ? table : Buffer.concat([table, Buffer.alloc(4 - (table.length % 4))]);
  for (let offset = 0; offset < padded.length; offset += 4) {
    sum = (sum + padded.readUInt32BE(offset)) >>> 0;
  }
  return sum;
}

// ---------------------------------------------------------------------------
// Tables
// ---------------------------------------------------------------------------

/**
 * One rectangular contour, inset from the advance box. A single closed contour
 * of four on-curve points, with long-form (int16) coordinate deltas — the
 * simplest encoding `glyf` allows, chosen so nothing here depends on the
 * short-form flag bits being right.
 * @param {number} advance
 */
function rectangleGlyph(advance) {
  const xMin = 40;
  const xMax = Math.max(xMin + 40, advance - 40);
  const yMin = 0;
  const yMax = 700;
  /** @type {number[]} */
  const out = [];
  i16(out, 1); // numberOfContours
  i16(out, xMin);
  i16(out, yMin);
  i16(out, xMax);
  i16(out, yMax);
  u16(out, 3); // endPtsOfContours[0]
  u16(out, 0); // instructionLength
  // Four on-curve points, no repeat, long-form deltas (bits 0x02/0x10/0x20 clear).
  for (let index = 0; index < 4; index += 1) u8(out, 0x01);
  // x deltas: xMin, +(xMax-xMin), 0, -(xMax-xMin)
  i16(out, xMin);
  i16(out, xMax - xMin);
  i16(out, 0);
  i16(out, -(xMax - xMin));
  // y deltas: yMin, 0, +(yMax-yMin), 0
  i16(out, yMin);
  i16(out, 0);
  i16(out, yMax - yMin);
  i16(out, 0);
  return { bytes: toBuffer(out), xMin, yMin, xMax, yMax };
}

/**
 * `cmap` format 4 (Windows BMP). Every codepoint these fonts carry is in the
 * BMP — the PUA block used is U+E000-U+F8FF — so one format 4 subtable under
 * platform 3 / encoding 1 is the complete mapping, and is what every engine
 * looks for first.
 * @param {Array<{codePoint: number, glyphId: number}>} mappings
 */
function buildCmap(mappings) {
  const sorted = [...mappings].sort((a, b) => a.codePoint - b.codePoint);

  /** @type {Array<{start: number, end: number, delta: number}>} */
  const segments = [];
  for (const entry of sorted) {
    const last = segments[segments.length - 1];
    // Extend the current run only while BOTH the codepoint and the glyph id
    // stay contiguous — that is exactly the condition under which one
    // `idDelta` describes the whole run.
    if (
      last !== undefined &&
      entry.codePoint === last.end + 1 &&
      entry.glyphId === last.end + last.delta + 1
    ) {
      last.end = entry.codePoint;
      continue;
    }
    segments.push({
      start: entry.codePoint,
      end: entry.codePoint,
      delta: entry.glyphId - entry.codePoint,
    });
  }
  // The mandatory terminating segment.
  segments.push({ start: 0xffff, end: 0xffff, delta: 1 });

  const segCount = segments.length;
  let searchRange = 2;
  let entrySelector = 0;
  while (searchRange * 2 <= segCount * 2) {
    searchRange *= 2;
    entrySelector += 1;
  }

  /** @type {number[]} */
  const sub = [];
  u16(sub, 4); // format
  u16(sub, 16 + segCount * 8); // length
  u16(sub, 0); // language
  u16(sub, segCount * 2);
  u16(sub, searchRange);
  u16(sub, entrySelector);
  u16(sub, segCount * 2 - searchRange);
  for (const segment of segments) u16(sub, segment.end);
  u16(sub, 0); // reservedPad
  for (const segment of segments) u16(sub, segment.start);
  // `idDelta` is added to the character code modulo 65536, so it is written as
  // a plain uint16 of the wrapped difference; the spec's int16 typing is a
  // description of the same 16 bits.
  for (const segment of segments) u16(sub, ((segment.delta % 0x10000) + 0x10000) % 0x10000);
  for (const _segment of segments) u16(sub, 0); // idRangeOffset

  /** @type {number[]} */
  const out = [];
  u16(out, 0); // version
  u16(out, 1); // numTables
  u16(out, 3); // platformID (Windows)
  u16(out, 1); // encodingID (BMP)
  u32(out, 12); // offset to the subtable
  return Buffer.concat([toBuffer(out), toBuffer(sub)]);
}

/**
 * `name`, format 0, Windows/Unicode BMP/en-US only. The four IDs an engine and
 * OTS actually require plus a version string.
 * @param {{family: string, subfamily: string, postScript: string}} names
 */
function buildName(names) {
  const records = [
    { id: 1, text: names.family },
    { id: 2, text: names.subfamily },
    { id: 3, text: `${names.family} ${names.subfamily} Typeover Fixture` },
    { id: 4, text: `${names.family} ${names.subfamily}` },
    { id: 5, text: 'Version 1.000' },
    { id: 6, text: names.postScript },
  ];

  /** @type {number[]} */
  const storage = [];
  const encoded = records.map((record) => {
    const offset = storage.length;
    for (const character of record.text) u16(storage, character.charCodeAt(0));
    return { id: record.id, offset, length: storage.length - offset };
  });

  /** @type {number[]} */
  const out = [];
  u16(out, 0); // format
  u16(out, encoded.length);
  u16(out, 6 + encoded.length * 12); // stringOffset
  for (const record of encoded) {
    u16(out, 3); // platformID
    u16(out, 1); // encodingID
    u16(out, 0x0409); // languageID
    u16(out, record.id);
    u16(out, record.length);
    u16(out, record.offset);
  }
  return Buffer.concat([toBuffer(out), toBuffer(storage)]);
}

/**
 * @param {{weightClass: number, firstChar: number, lastChar: number, avgWidth: number}} options
 */
function buildOs2(options) {
  /** @type {number[]} */
  const out = [];
  u16(out, 4); // version
  i16(out, options.avgWidth); // xAvgCharWidth
  u16(out, options.weightClass);
  u16(out, 5); // usWidthClass (medium)
  u16(out, 0); // fsType: installable embedding
  i16(out, 650); // ySubscriptXSize
  i16(out, 600);
  i16(out, 0);
  i16(out, 75);
  i16(out, 650); // ySuperscriptXSize
  i16(out, 600);
  i16(out, 0);
  i16(out, 350);
  i16(out, 50); // yStrikeoutSize
  i16(out, 300); // yStrikeoutPosition
  i16(out, 0); // sFamilyClass
  for (let index = 0; index < 10; index += 1) u8(out, 0); // panose
  u32(out, 0); // ulUnicodeRange1
  u32(out, 0);
  u32(out, 0);
  u32(out, 0);
  tag(out, 'TYPE'); // achVendID
  u16(out, 0x0040); // fsSelection: REGULAR
  u16(out, options.firstChar);
  u16(out, options.lastChar);
  i16(out, ASCENDER); // sTypoAscender
  i16(out, DESCENDER); // sTypoDescender
  i16(out, 0); // sTypoLineGap
  u16(out, ASCENDER); // usWinAscent
  u16(out, -DESCENDER); // usWinDescent
  u32(out, 1); // ulCodePageRange1: Latin 1
  u32(out, 0); // ulCodePageRange2
  i16(out, 500); // sxHeight
  i16(out, 700); // sCapHeight
  u16(out, 0); // usDefaultChar
  u16(out, 0x20); // usBreakChar
  u16(out, 1); // usMaxContext
  return toBuffer(out);
}

function buildPost() {
  /** @type {number[]} */
  const out = [];
  u32(out, 0x00030000); // version 3.0 — no glyph names
  u32(out, 0); // italicAngle
  i16(out, -100); // underlinePosition
  i16(out, 50); // underlineThickness
  u32(out, 0); // isFixedPitch
  u32(out, 0);
  u32(out, 0);
  u32(out, 0);
  u32(out, 0);
  return toBuffer(out);
}

/**
 * @param {{numGlyphs: number, xMin: number, yMin: number, xMax: number, yMax: number}} options
 */
function buildHead(options) {
  /** @type {number[]} */
  const out = [];
  u32(out, 0x00010000); // version
  u32(out, 0x00010000); // fontRevision
  u32(out, 0); // checkSumAdjustment — patched after the file is assembled
  u32(out, 0x5f0f3cf5); // magicNumber
  u16(out, 0x0003); // flags
  u16(out, UNITS_PER_EM);
  // Fixed timestamps (2020-01-01T00:00:00Z in seconds since 1904-01-01) keep
  // the output byte-deterministic; a `Date.now()` here would make every
  // regeneration a spurious diff.
  u32(out, 0);
  u32(out, 3660595200);
  u32(out, 0);
  u32(out, 3660595200);
  i16(out, options.xMin);
  i16(out, options.yMin);
  i16(out, options.xMax);
  i16(out, options.yMax);
  u16(out, 0); // macStyle
  u16(out, 8); // lowestRecPPEM
  i16(out, 2); // fontDirectionHint
  i16(out, 1); // indexToLocFormat: long
  i16(out, 0); // glyphDataFormat
  return toBuffer(out);
}

/**
 * @param {{advanceWidthMax: number, minLsb: number, xMaxExtent: number, numberOfHMetrics: number}} options
 */
function buildHhea(options) {
  /** @type {number[]} */
  const out = [];
  u32(out, 0x00010000); // version
  i16(out, ASCENDER);
  i16(out, DESCENDER);
  i16(out, 0); // lineGap
  u16(out, options.advanceWidthMax);
  i16(out, options.minLsb); // minLeftSideBearing
  i16(out, 0); // minRightSideBearing
  i16(out, options.xMaxExtent);
  i16(out, 1); // caretSlopeRise
  i16(out, 0); // caretSlopeRun
  i16(out, 0); // caretOffset
  i16(out, 0);
  i16(out, 0);
  i16(out, 0);
  i16(out, 0);
  i16(out, 0); // metricDataFormat
  u16(out, options.numberOfHMetrics);
  return toBuffer(out);
}

/** @param {number} numGlyphs */
function buildMaxp(numGlyphs) {
  /** @type {number[]} */
  const out = [];
  u32(out, 0x00010000); // version 1.0
  u16(out, numGlyphs);
  u16(out, 4); // maxPoints
  u16(out, 1); // maxContours
  u16(out, 0); // maxCompositePoints
  u16(out, 0); // maxCompositeContours
  u16(out, 2); // maxZones
  u16(out, 0); // maxTwilightPoints
  u16(out, 0); // maxStorage
  u16(out, 0); // maxFunctionDefs
  u16(out, 0); // maxInstructionDefs
  u16(out, 0); // maxStackElements
  u16(out, 0); // maxSizeOfInstructions
  u16(out, 0); // maxComponentElements
  u16(out, 0); // maxComponentDepth
  return toBuffer(out);
}

// ---------------------------------------------------------------------------
// Assembly
// ---------------------------------------------------------------------------

/**
 * @param {Array<{tag: string, data: Buffer}>} tables
 * @returns {Buffer}
 */
function assembleSfnt(tables) {
  const sorted = [...tables].sort((a, b) => (a.tag < b.tag ? -1 : 1));
  const numTables = sorted.length;
  let searchRange = 16;
  let entrySelector = 0;
  while (searchRange * 2 <= numTables * 16) {
    searchRange *= 2;
    entrySelector += 1;
  }

  /** @type {number[]} */
  const header = [];
  u32(header, 0x00010000); // sfntVersion: TrueType outlines
  u16(header, numTables);
  u16(header, searchRange);
  u16(header, entrySelector);
  u16(header, numTables * 16 - searchRange);

  let offset = 12 + numTables * 16;
  /** @type {number[]} */
  const directory = [];
  /** @type {Buffer[]} */
  const bodies = [];
  for (const table of sorted) {
    tag(directory, table.tag);
    u32(directory, checksum(table.data));
    u32(directory, offset);
    u32(directory, table.data.length);
    const padding = (4 - (table.data.length % 4)) % 4;
    bodies.push(table.data);
    if (padding > 0) bodies.push(Buffer.alloc(padding));
    offset += table.data.length + padding;
  }

  const file = Buffer.concat([toBuffer(header), toBuffer(directory), ...bodies]);

  // `head.checkSumAdjustment` is 0xB1B0AFBA minus the checksum of the WHOLE
  // file computed with that field zeroed — which it already is, because
  // `buildHead` writes zero there and the directory entry above was computed
  // from that same zeroed buffer.
  const headEntry = sorted.findIndex((table) => table.tag === 'head');
  const headOffset = file.readUInt32BE(12 + headEntry * 16 + 8);
  file.writeUInt32BE((0xb1b0afba - checksum(file)) >>> 0, headOffset + 8);
  return file;
}

/**
 * @param {{
 *   family: string,
 *   subfamily: string,
 *   postScript: string,
 *   weightClass: number,
 *   glyphs: Array<{codePoints: number[], advance: number}>,
 * }} spec
 */
function buildFont(spec) {
  // Glyph 0 is always `.notdef`. Its advance is deliberately 500 — the same as
  // the body face's letters — so that a notdef box and a body-face letter are
  // NOT distinguishable by width. That is on purpose: the test's positive
  // assertion is "this measured exactly the icon face's designed advance", and
  // making the two failure modes indistinguishable from each other keeps the
  // test from accidentally passing on a coincidence.
  const glyphSpecs = [{ codePoints: [], advance: 500 }, ...spec.glyphs];

  /** @type {Buffer[]} */
  const glyphBodies = [];
  /** @type {number[]} */
  const advances = [];
  /** @type {Array<{codePoint: number, glyphId: number}>} */
  const mappings = [];
  let xMin = 0;
  let yMin = 0;
  let xMax = 0;
  let yMax = 0;

  glyphSpecs.forEach((glyph, glyphId) => {
    const rectangle = rectangleGlyph(glyph.advance);
    glyphBodies.push(rectangle.bytes);
    advances.push(glyph.advance);
    xMin = Math.min(xMin, rectangle.xMin);
    yMin = Math.min(yMin, rectangle.yMin);
    xMax = Math.max(xMax, rectangle.xMax);
    yMax = Math.max(yMax, rectangle.yMax);
    for (const codePoint of glyph.codePoints) mappings.push({ codePoint, glyphId });
  });

  const numGlyphs = glyphSpecs.length;

  /** @type {number[]} */
  const loca = [];
  let glyfOffset = 0;
  for (const body of glyphBodies) {
    u32(loca, glyfOffset);
    glyfOffset += body.length;
  }
  u32(loca, glyfOffset);

  /** @type {number[]} */
  const hmtx = [];
  for (const advance of advances) {
    u16(hmtx, advance);
    i16(hmtx, 40); // leftSideBearing — matches `rectangleGlyph`'s xMin
  }

  const codePoints = mappings.map((entry) => entry.codePoint);
  const tables = [
    { tag: 'head', data: buildHead({ numGlyphs, xMin, yMin, xMax, yMax }) },
    {
      tag: 'hhea',
      data: buildHhea({
        advanceWidthMax: Math.max(...advances),
        minLsb: 40,
        xMaxExtent: xMax,
        numberOfHMetrics: numGlyphs,
      }),
    },
    { tag: 'maxp', data: buildMaxp(numGlyphs) },
    {
      tag: 'OS/2',
      data: buildOs2({
        weightClass: spec.weightClass,
        firstChar: codePoints.length > 0 ? Math.min(...codePoints) : 0,
        lastChar: codePoints.length > 0 ? Math.max(...codePoints) : 0,
        avgWidth: Math.round(advances.reduce((sum, value) => sum + value, 0) / advances.length),
      }),
    },
    { tag: 'hmtx', data: toBuffer(hmtx) },
    { tag: 'cmap', data: buildCmap(mappings) },
    { tag: 'loca', data: toBuffer(loca) },
    { tag: 'glyf', data: Buffer.concat(glyphBodies) },
    {
      tag: 'name',
      data: buildName({
        family: spec.family,
        subfamily: spec.subfamily,
        postScript: spec.postScript,
      }),
    },
    { tag: 'post', data: buildPost() },
  ];

  return assembleSfnt(tables);
}

// ---------------------------------------------------------------------------
// The three fixture faces
// ---------------------------------------------------------------------------

/** Codepoints borrowed from real icon sets, so the fixtures look like real pages. */
export const FA_HOME = 0xf015;
export const FA_FLOPPY = 0xf0c7;
export const MATERIAL_SETTINGS = 0xe8b8;
/** The custom set the PUA heuristic has to find on its own. */
export const CUSTOM_ICON_START = 0xe900;
export const CUSTOM_ICON_COUNT = 12;

export const ADVANCE_FA = 611;
export const ADVANCE_MATERIAL = 733;
export const ADVANCE_CUSTOM = 859;
export const ADVANCE_ICON_ASCII = 850;
export const ADVANCE_BODY = 500;

/** Printable ASCII, which both the body face and the icon faces cover. */
const ASCII = [];
for (let codePoint = 0x20; codePoint <= 0x7e; codePoint += 1) ASCII.push(codePoint);

const customIcons = [];
for (let index = 0; index < CUSTOM_ICON_COUNT; index += 1) {
  customIcons.push(CUSTOM_ICON_START + index);
}

const outputs = [
  {
    file: 'typeover-icon-solid.ttf',
    font: buildFont({
      family: 'Typeover Icon Solid',
      subfamily: 'Regular',
      postScript: 'TypeoverIconSolid',
      weightClass: 900,
      glyphs: [
        { codePoints: [FA_HOME], advance: ADVANCE_FA },
        { codePoints: [FA_FLOPPY], advance: ADVANCE_FA },
        { codePoints: [MATERIAL_SETTINGS], advance: ADVANCE_MATERIAL },
        ...customIcons.map((codePoint) => ({ codePoints: [codePoint], advance: ADVANCE_CUSTOM })),
        ...ASCII.map((codePoint) => ({ codePoints: [codePoint], advance: ADVANCE_ICON_ASCII })),
      ],
    }),
  },
  {
    // The same family NAME is registered at weight 400 in the Font Awesome
    // fixture and points here. It has NO private-use coverage at all, which is
    // what makes `font-weight` preservation testable: clobber the weight and
    // the engine picks this face, which has no glyph for U+F015, and the icon
    // is a notdef. Font Awesome Free really does work this way — the solid
    // icons live only in the 900 face.
    file: 'typeover-icon-regular.ttf',
    font: buildFont({
      family: 'Typeover Icon Regular',
      subfamily: 'Regular',
      postScript: 'TypeoverIconRegular',
      weightClass: 400,
      glyphs: ASCII.map((codePoint) => ({ codePoints: [codePoint], advance: ADVANCE_ICON_ASCII })),
    }),
  },
  {
    // The face a capture APPLIES. ASCII only: it is what makes an unpreserved
    // icon codepoint render as a notdef.
    file: 'typeover-body-face.ttf',
    font: buildFont({
      family: 'Typeover Body Face',
      subfamily: 'Regular',
      postScript: 'TypeoverBodyFace',
      weightClass: 400,
      glyphs: ASCII.map((codePoint) => ({ codePoints: [codePoint], advance: ADVANCE_BODY })),
    }),
  },
];

// Only write when run directly (`node scripts/make-icon-test-fonts.mjs`), so
// that the e2e suite can import the codepoint and advance constants above
// without the import having a side effect on the working tree. The e2e
// assertions and the generated fonts are then the SAME numbers rather than two
// copies that can drift.
if (import.meta.url === `file://${process.argv[1]}`) {
  for (const output of outputs) {
    const path = join(ASSETS_DIR, output.file);
    writeFileSync(path, output.font);
    process.stdout.write(`wrote ${path} (${output.font.length} bytes)\n`);
  }
}
