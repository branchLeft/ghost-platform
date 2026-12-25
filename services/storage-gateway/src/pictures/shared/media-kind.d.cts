// Types for media-kind.cjs, a byte-identical copy of adapters/scanning-storage/src/media-kind.js.
// The copy test in test/pictures-shared-copies.test.ts fails if the two differ.

export declare const MEDIA_KIND: Readonly<{
  VIDEO_OR_AUDIO: 'video-or-audio';
  OTHER: 'other';
}>;
export type MediaKind = (typeof MEDIA_KIND)[keyof typeof MEDIA_KIND];
export declare function classifyMediaKind(input: unknown): MediaKind;
export declare function detectVideoAudioFamily(input: unknown): string | null;
