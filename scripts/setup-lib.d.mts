export function command(bin: string, args: string[], platform?: string): { file: string; args: string[]; shell: boolean };
export function parseSecretNames(stdout: string): Set<string> | null;
export function planSecrets(a: {
  existing: Set<string> | null;
  typedPassword: string;
}): { ok: false } | { ok: true; password: "typed" | "generate" | "keep"; encryptionKey: "generate" | "keep" };
export function r2Disabled(output: string): boolean;
export function deployQuestion(output: string): string | null;
