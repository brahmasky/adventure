/** Pure ADR-conformance checks. Each takes the text it needs and returns violations ([] = conforms). */

export function dependencyProblems(packageJson: string): string[] {
  const deps = (JSON.parse(packageJson) as { dependencies?: Record<string, string> }).dependencies ?? {};
  const names = Object.keys(deps);
  return names.length === 0 ? [] : [`package.json dependencies is not empty: ${names.join(", ")}`];
}

/** Files whose `claude` literals are model/family names omp is configured with, not binaries (each with its reason). */
export const CLAUDE_MODEL_NAME_FILES: Record<string, string> = {
  "src/omp/model-tiers.ts": "tier table: model ids (claude-opus-5-5) and the family label, resolved by omp",
  "src/omp/omp-discovery.ts": "omp discovery-provider ids (ADR 0032 5.1 k): \"claude\" names Claude Code's config dirs omp would read, disabled",
  "src/omp/model-string.ts": "family classifier: id.startsWith('claude') and the ModelFamily union"
};

/**
 * ADR 0032 D7. Ways to reach Claude outside omp, each by a documented pattern:
 * - the API host `api.anthropic.com`;
 * - an Anthropic SDK import (`@anthropic-ai/*` or `anthropic`) via `from` or `require`;
 * - a subprocess call (spawn, spawnSync, execFile, execFileSync, exec, execSync, fork) whose first argument is a string
 *   literal ending in `/claude` (a path to the binary);
 * - any string literal that is exactly `claude` or `claude-<suffix>`, or a path ending in one (/^(.*\/)?claude(-[\w-]+)?$/), outside comment lines and
 *   outside CLAUDE_MODEL_NAME_FILES. This catches `const bin = "claude"; spawn(bin)`, `?? "claude"` defaults and a
 *   `claude-code` binary. A binary assembled at runtime from parts is not detectable hermetically.
 * Provider/tier names (`"sonnet@anthropic"`) are model ids routed through omp and do not match.
 */
export function claudeAccessProblems(files: ReadonlyArray<{ path: string; text: string }>): string[] {
  const checks: Array<[string, RegExp]> = [
    ["Anthropic API host", /api\.anthropic\.com/],
    ["Anthropic SDK import", /(?:from\s+|require\(\s*)["'](?:@anthropic-ai\/[^"']*|anthropic)["']/],
    ["spawns the claude binary", /\b(?:spawn|spawnSync|execFile|execFileSync|exec|execSync|fork)\(\s*["'`][^"'`\s]*\/claude["'`]/]
  ];
  return files.flatMap((f) => {
    const out = checks.filter(([, re]) => re.test(f.text)).map(([what]) => `${f.path}: ${what}`);
    const code = f.text.split("\n").filter((l) => !/^\s*(\/\/|\/?\*)/.test(l)).join("\n");
    const literal = [...code.matchAll(/(["'`])((?:[^"'`\s]*\/)?claude(?:-[\w-]+)?)\1/g)].length > 0;
    if (literal && !(f.path in CLAUDE_MODEL_NAME_FILES)) out.push(`${f.path}: string literal naming a claude binary`);
    return out;
  });
}

/** ADR 0034 1.6 (R13): env names that look like a switch (suffix OFF, DISABLE(D), SHADOW, ENABLED, ON, ARM, MODE, SKIP). Sorted, distinct. */
export function switchEnvNames(texts: readonly string[]): string[] {
  const out = new Set<string>();
  for (const t of texts) for (const m of t.matchAll(/\bHOUGE_[A-Z0-9_]*_(?:OFF|DISABLED?|SHADOW|ENABLED|ON|ARM|MODE|SKIP)\b/g)) out.add(m[0]);
  return [...out].sort();
}

/**
 * The modes the front door can take: the string literals of the `JevTriageMode` union. The resolver reads no raw env
 * string any more (it returns a typed {mode, cause}), so the union is the whole surface. Sorted, distinct.
 */
export function triageModes(jevFlagsSrc: string): string[] {
  const modes = new Set<string>();
  const union = /export type JevTriageMode =([^;]+);/.exec(jevFlagsSrc)?.[1] ?? "";
  for (const m of union.matchAll(/"([a-z]+)"/g)) modes.add(m[1] as string);
  return [...modes].sort();
}

/** ADR 0034 1.6 (R13): the paths of the files whose text contains any retired flag name. Sorted. */
export function retiredNameFiles(files: readonly { path: string; text: string }[], names: readonly string[]): string[] {
  return files.filter((f) => names.some((n) => f.text.includes(n))).map((f) => f.path).sort();
}

/**
 * ADR 0032 7.11: the executable lines that still name omp's Google provider (`google-antigravity`) or one of its retired
 * tiers (`opus@antigravity`, `sonnet@antigravity`). A whole-line comment is skipped (it may record history); a trailing
 * comment on a code line is not. Each hit is `path:line`.
 */
export function googleOmpLines(files: ReadonlyArray<{ path: string; text: string }>): string[] {
  return files.flatMap((f) => f.text.split("\n").flatMap((l, i) =>
    !/^\s*(\/\/|\/?\*)/.test(l) && /google-antigravity|@antigravity\b/.test(l) ? [`${f.path}:${i + 1}`] : []));
}
