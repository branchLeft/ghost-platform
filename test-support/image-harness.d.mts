// Types for the parts of image-harness.mjs the TypeScript image tests use.
export function docker(...args: string[]): string;
export function reservePort(): Promise<number>;
