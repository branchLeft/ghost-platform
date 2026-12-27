// Types for content-type.cjs, a byte-identical copy of adapters/scanning-storage/src/content-type.js.
// The copy test in test/pictures-shared-copies.test.ts fails if the two differ.

export declare function sniffImageContentType(input: unknown): string | null;
export declare function stampImageContentType(wrapped: unknown): boolean;
