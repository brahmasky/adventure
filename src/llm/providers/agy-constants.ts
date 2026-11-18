// Leaf module: constants shared by agy-cli (the voice leg) and agy-leg (the contained leg). Imports nothing.

/**
 * Error markers that mean "this leg cannot serve right now" rather than "this request failed": a retired
 * model pin and auth walls. Diagnostic, not control flow.
 */
export const UNAVAILABLE_MARKERS = [
  "invalid model selection",
  "not logged in",
  "please log in",
  "/login",
  "no api key",
  "unauthenticated",
  "sign in",
  "authentication failed"
];

export const AGY_DEFAULT_MAX_BYTES = 262_144; // 256 KB: a general model won't over-produce; ample for prose.
/** The audit label when no model was passed and agy chose its own default (the listing failed). */
export const AGY_OWN_DEFAULT = "agy-default";
/** agy is never run with a cwd inside a git repo (round 2 N1): code-owned refusal, the chain treats it as unavailable. */
export const AGY_GIT_CWD_REFUSED = "agy refused: its working directory is inside a git repository";
