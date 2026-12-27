// Types for image-kind.cjs, a byte-identical copy of adapters/scanning-storage/src/image-kind.js.
// The copy test in test/pictures-shared-copies.test.ts fails if the two differ.

export declare const IMAGE_KIND: Readonly<{
  JPEG: 'jpeg';
  PNG: 'png';
  GIF: 'gif';
  WEBP: 'webp';
  TIFF: 'tiff';
  HEIF: 'heif';
}>;
export type ImageKind = (typeof IMAGE_KIND)[keyof typeof IMAGE_KIND];
export declare const HEIF_IMAGE_BRANDS: ReadonlySet<string>;
export declare function recognisedImageKind(input: unknown): ImageKind | null;
export declare function isRecognisedImage(input: unknown): boolean;
