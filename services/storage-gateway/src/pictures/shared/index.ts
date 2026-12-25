// The one import point for the picture readers. They are CommonJS copies of
// the scanning adapter's readers (each has a .d.cts beside it); a copy must
// stay byte-identical to its source, which a test checks.
export { IMAGE_KIND, recognisedImageKind, type ImageKind } from './image-kind.cjs';
export { MEDIA_KIND, classifyMediaKind, type MediaKind } from './media-kind.cjs';
export { sniffImageContentType } from './content-type.cjs';
