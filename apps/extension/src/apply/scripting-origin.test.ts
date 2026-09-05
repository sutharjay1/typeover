// SPDX-License-Identifier: GPL-3.0-or-later
// A structural guard, not a behavioural test.
//
// `chrome.scripting.removeCSS` is ORIGIN-MATCHED (measured, M4-4, Chromium
// 151): a sheet inserted as `AUTHOR` and removed as `USER` is not removed, and
// the call RESOLVES anyway. So an origin disagreement between the code that
// injects and the code that reverts is a permanently unrevertable page that
// reports success — the failure SPEC §6.5 says destroys trust, arriving
// silently.
//
// `apply/execute.ts` names the origin once, in `APPLY_CSS_ORIGIN`, and wraps
// both calls in `insertApplyCss` / `removeApplyCss`. `revert.test.ts` asserts
// the two default contexts share the same function OBJECT. That still leaves
// one way to drift: somebody adds a THIRD call site — in the content script, in
// a future picker, in a popup helper — that reads the constant correctly and
// then passes the wrong one, or that omits `origin` entirely and inherits
// Chrome's default. Nothing in the type system notices.
//
// This file notices. It reads the package's own source and asserts the two APIs
// are CALLED from exactly one file. It is deliberately a source scan rather
// than a lint rule because the property is "how many places call this", which
// no type or runtime assertion can see.
//
// IT SCANS CODE, NOT PROSE, and that distinction is the whole difficulty. This
// repository documents heavily: the first version of this file matched raw
// substrings and reported FOUR callers of `chrome.scripting.insertCSS`, three
// of which were comments describing the call. A guard that cannot tell a call
// from a sentence about a call is a guard that gets suppressed the first time
// someone writes a good comment. So the source is stripped of comments and
// string bodies first, by {@link stripCommentsAndStrings} — which is itself
// tested below, because an over-eager stripper that returned nothing would make
// every assertion here pass vacuously.

import { readdir, readFile } from 'node:fs/promises';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SRC_ROOT = fileURLToPath(new URL('..', import.meta.url));
const ENTRYPOINTS_ROOT = fileURLToPath(new URL('../../entrypoints', import.meta.url));

/** The one module allowed to call these, relative to `src/`. */
const OWNER = join('apply', 'execute.ts');

/**
 * `source` with every comment removed, so a scan sees only executable text.
 *
 * `emptyStrings` additionally blanks string BODIES, keeping the quotes. The two
 * scans below want different things: counting CALL SITES wants string bodies
 * gone (a URL or a message containing `chrome.scripting.insertCSS(` is not a
 * call), while counting ORIGIN LITERALS obviously wants them kept. String
 * scanning happens either way, because a `//` inside a string is not a comment.
 *
 * Not a JS parser and not trying to be. It handles line comments, block
 * comments, the three string forms, and backslash escapes; it does not handle
 * regex literals containing quote characters, which this package's source does
 * not have. The self-tests below pin what it does.
 */
function stripComments(source: string, options: { emptyStrings: boolean }): string {
  let out = '';
  let index = 0;
  while (index < source.length) {
    const two = source.slice(index, index + 2);
    if (two === '//') {
      const end = source.indexOf('\n', index);
      index = end === -1 ? source.length : end;
      continue;
    }
    if (two === '/*') {
      const end = source.indexOf('*/', index + 2);
      index = end === -1 ? source.length : end + 2;
      continue;
    }
    const quote = source[index];
    if (quote === "'" || quote === '"' || quote === '`') {
      const start = index;
      index += 1;
      while (index < source.length) {
        if (source[index] === '\\') {
          index += 2;
          continue;
        }
        if (source[index] === quote) break;
        index += 1;
      }
      index += 1;
      out += options.emptyStrings ? `${quote}${quote}` : source.slice(start, index);
      continue;
    }
    out += source[index];
    index += 1;
  }
  return out;
}

/** Comments and string bodies both gone — what a call-site scan reads. */
const stripCommentsAndStrings = (source: string) => stripComments(source, { emptyStrings: true });

async function typeScriptFiles(root: string): Promise<string[]> {
  const found: string[] = [];
  const walk = async (directory: string): Promise<void> => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const full = join(directory, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
        continue;
      }
      if (entry.name.endsWith('.ts')) found.push(full);
    }
  };
  await walk(root);
  return found;
}

/** Every shipped module whose CODE calls `chrome.scripting.<api>(`. */
async function callers(api: string): Promise<string[]> {
  const needle = `chrome.scripting.${api}(`;
  const hits: string[] = [];
  for (const root of [SRC_ROOT, ENTRYPOINTS_ROOT]) {
    for (const file of await typeScriptFiles(root)) {
      // Test files are excluded: they legitimately name the API in fakes and
      // are not shipped. Every production module is in scope.
      if (file.endsWith('.test.ts')) continue;
      const code = stripCommentsAndStrings(await readFile(file, 'utf8'));
      if (code.includes(needle)) hits.push(relative(SRC_ROOT, file).split(sep).join(sep));
    }
  }
  return hits.sort();
}

// ---------------------------------------------------------------------------
// The stripper's own self-tests — this file's verification harness
// ---------------------------------------------------------------------------

describe('stripCommentsAndStrings', () => {
  it('removes a line comment but keeps the code around it', () => {
    const code = stripCommentsAndStrings('a(); // chrome.scripting.insertCSS(\nb();');
    expect(code).toContain('a();');
    expect(code).toContain('b();');
    expect(code).not.toContain('insertCSS');
  });

  it('removes a block comment, including a multi-line one', () => {
    const code = stripCommentsAndStrings('a();\n/**\n * chrome.scripting.removeCSS(x)\n */\nb();');
    expect(code).not.toContain('removeCSS');
    expect(code).toContain('a();');
    expect(code).toContain('b();');
  });

  it('empties string bodies but keeps the quotes', () => {
    expect(stripCommentsAndStrings("const x = 'AUTHOR';")).toBe("const x = '';");
    expect(stripCommentsAndStrings('const x = "AUTHOR";')).toBe('const x = "";');
    expect(stripCommentsAndStrings('const x = `AUTHOR`;')).toBe('const x = ``;');
  });

  it('does not treat // inside a string as a comment', () => {
    const code = stripCommentsAndStrings("const u = 'http://x'; call();");
    expect(code).toContain('call();');
  });

  it('handles an escaped quote inside a string', () => {
    const code = stripCommentsAndStrings("const x = 'a\\'b'; call();");
    expect(code).toContain('call();');
  });

  it('leaves ordinary code completely untouched', () => {
    const source = 'export function f(a: number): number {\n  return a + 1;\n}\n';
    expect(stripCommentsAndStrings(source)).toBe(source);
  });

  it('keeps string bodies when asked, while still removing comments', () => {
    // The mode the origin-literal count uses. Both halves matter: the literal
    // survives, and a comment quoting it does not.
    const source = "// origin: 'USER' is discussed here\nconst o = 'AUTHOR';";
    const kept = stripComments(source, { emptyStrings: false });
    expect(kept).toBe("\nconst o = 'AUTHOR';");
    expect(kept).not.toContain('USER');
  });
});

// ---------------------------------------------------------------------------
// The guard
// ---------------------------------------------------------------------------

describe('the chrome.scripting CSS calls', () => {
  it('are made from exactly one module, so the origin cannot drift', async () => {
    expect(await callers('insertCSS')).toEqual([OWNER]);
    expect(await callers('removeCSS')).toEqual([OWNER]);
  });

  it('would have been found elsewhere — the scanner is not vacuous', async () => {
    // The standing rule: an absence is only a claim if the same measurement
    // would have reported a presence. `chrome.scripting.executeScript` IS called
    // from a second module (`apply/revert.ts`'s cleanup context), and by the
    // same scanner, so a scan that simply never matched anything fails here.
    const executeScriptCallers = await callers('executeScript');
    expect(executeScriptCallers).toEqual([join('apply', 'revert.ts')]);
  });

  it('scans a non-trivial number of shipped files', async () => {
    // A walk that silently returned nothing would make every assertion above
    // pass. This is the floor that makes the walk itself a measurement.
    const shipped = (await typeScriptFiles(SRC_ROOT)).filter((file) => !file.endsWith('.test.ts'));
    expect(shipped.length).toBeGreaterThan(10);
  });

  it('names the origin exactly once in the shipped code', async () => {
    const code = stripComments(await readFile(join(SRC_ROOT, OWNER), 'utf8'), {
      emptyStrings: false,
    });
    // The `APPLY_CSS_ORIGIN` declaration itself. Every other reference is the
    // identifier, which is what makes a mismatch impossible rather than merely
    // unlikely — and a `'USER'` appearing anywhere in the shipped code is the
    // cascade-band change `apply/execute.ts` DECISION 1 argues against, which
    // should be a deliberate act that turns this red.
    const literals = code.match(/'AUTHOR'|"AUTHOR"|'USER'|"USER"/g) ?? [];
    expect(literals).toEqual(["'AUTHOR'"]);
  });
});
