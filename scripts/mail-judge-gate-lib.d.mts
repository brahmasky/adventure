export interface LegAttempt { leg_index: number; provider: string; outcome: string; error_kind?: string }
export function legVerdict(attempts: readonly LegAttempt[]): { status: "FAIL" | "INCONCLUSIVE" | null; line: string; why: string };
