// Phone layout classes (T-089). Tailwind scans these strings, so keep each class written out in full.

/** Selects and text inputs: at least 44 px tall below 640 px (WCAG 2.5.5 target size). */
export const tapSelect = 'max-sm:min-h-11';
/** A label that holds a checkbox: a 44 px tall row below 640 px so the whole row is the hit area. */
export const tapCheckRow = 'max-sm:min-h-11';
/** Checkbox glyph size: 20 px on phones, the browser default size from 640 px up. */
export const tapCheckbox = 'max-sm:h-5 max-sm:w-5';
/** Full-width, 44 px tall action button on phones; natural size from 640 px. */
export const tapButtonFull = 'max-sm:min-h-11 max-sm:w-full';
