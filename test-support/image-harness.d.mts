// Types for the parts of image-harness.mjs the TypeScript image tests use.
export function docker(...args: string[]): string;
export function reservePort(): Promise<number>;
export function labelArgs(component: string): string[];
export function removeContainerProven(name: string): void;
export function assertNothingLeft(component: string): void;
export function teardownOnce(parts: Record<string, () => void>): () => void;
