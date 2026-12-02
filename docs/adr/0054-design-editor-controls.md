# ADR 0054: Design editor controls (T-079)

Status: accepted. Every decision below is the recommended option, taken under the owner's standing permission, where the task
text (T-079) left the detail open. Nothing here changes the API, the template schema `igaro.card-design.v1`, the signed
payload, a token or the QR content. Only existing endpoints are used; there is no new dependency.

## What was built
The ID card and Certificate editors in the branding studio now behave like a desktop design app: undo/redo (100 steps),
copy/cut/paste/duplicate/delete, multi-select (Shift+click, marquee, Ctrl+A, Tab), keyboard move and resize, stacking order,
align and distribute, lock, zoom and pan, grid/snap/safe-area/bleed toggles, Ctrl+S, a labelled toolbar, a right-click menu and a
"Keyboard shortcuts" panel (`?`). Logic is in pure modules with unit tests (`apps/web/src/lib/studio-history.ts`,
`studio-clipboard.ts`, `studio-arrange.ts`, `studio-shortcuts.ts`, `studio-view.ts`); the React parts are thin
(`components/studio/use-design-editor.ts`, `editor-controls.tsx`, `design-canvas.tsx`, `design-tab.tsx`).

## Decisions

### D1. Group / ungroup is left out
The template schema has no group concept: a side is a flat `elements` list, every element has an `id` and a fixed set of fields,
and the validator rejects unknown fields. A group would need a new field or a nested element type, which changes the canonical
template and therefore `templateSha256`, the validator, the layout engine in `packages/card-design` and the worker's renderer.
That is a schema change (a new `schema` version), which T-079 forbids ("only if it fits the template schema without signing
changes"). Multi-select with moving, aligning and distributing together gives most of the benefit. Ctrl+G is not intercepted.

### D2. Lock is an editor-session setting, not part of the template
The schema has no `locked` field, so a lock cannot be saved without the same schema change as D1. Locks live in the page's memory
(like undo history), are cleared when a draft is reloaded, and protect against mistakes only: a locked element cannot be
dragged, resized, nudged, aligned, distributed, cut or deleted, and its settings are read-only until unlocked. A padlock mark and
the words "(locked)" in the element's accessible name show the state (not colour alone).

### D3. History is in memory, a drag is one step, held keys merge
History is a reducer over the whole template (immutable, so steps share structure and 100 steps are cheap). A drag (`begin` ...
`end`) is one step; typing in one inspector field merges into one step; a held arrow key (auto-repeat) merges after its first
step; every other change is its own step. A new edit after an undo drops the redo steps. "Unsaved" is "the current template is
not the saved one" (by reference), so undoing back to the saved state clears it. Saving does not clear the history. "Discard
unsaved changes" stays a separate button: it reloads the saved draft from the server and resets the history.

### D4. Required elements, and the "Verify only at" line
Holder name, credential number, the QR and (ID card front) the photo cannot be deleted or cut; the editor says "{element} is
required: hide it or move it instead." The "Verify only at" line is treated the same way because the validator demands exactly
one (`NOTICE_COUNT`, `HIDDEN_REQUIRED`). The QR and the verify line cannot be copied, pasted or duplicated (exactly one each).
Pasted elements get new unique ids, land 2 mm down and right (4 mm for a second paste of the same copy, ...), are kept inside the
card, go on top, and a side stops at 80 elements (the validator's limit).

### D5. In-editor clipboard only
Copy and cut keep a deep copy in the editor's memory. The system clipboard is neither read nor written, so nothing from outside
(another page, another app) can ever be parsed into a template. Ctrl+V pastes only what was copied in this editor.

### D6. Every structural action is validated before it is applied
Paste, duplicate, delete, cut, arrange, align, distribute and keyboard move/resize run through `introducesIssues`, which runs the
shared `validateTemplate` on the old and the new template and refuses the change if the new one has a save-blocking finding the old
one did not have (duplicate id, second QR, box outside the card, wrong photo/QR shape, ...). The editor then announces "That change
would make the design invalid, so it was not made." Move/align/distribute only change positions (never sizes), so the QR stays
square and the photo stays 4:5; corner drags keep a free element's shape when Shift is held, and the photo and QR always keep theirs.
Publishing rules (QR clearance, contrast) are unchanged and still shown live.

### D7. Stacking order is the list order; the QR is always on top
Bring forward/backward/to front/to back reorder `elements`. The renderer already draws the QR last whatever its place in the list
(ADR 0052), so reordering the QR is allowed but the editor says "The QR code is always drawn on top". Tab order of the canvas
follows the stacking order (the selected element is no longer moved to the end of the DOM).

### D8. Shortcut rules
- "mod" is Cmd on macOS and Ctrl elsewhere; the other key never counts (Ctrl+Z on a Mac does nothing).
- Shortcuts do not fire while focus is in a text field, colour field, number field, textarea, select, content-editable, a tab,
  a menu or an open dialog. The one exception is Ctrl/Cmd+S: it still saves from inside a field (and always stops the browser's
  "save page" dialog) because losing work to a browser dialog is worse than a surprise save; the field keeps every other key,
  including its own undo.
- Delete, Backspace, arrows, Esc, copy, cut and duplicate do nothing (and are not intercepted) with an empty selection, so the page
  keeps scrolling and Backspace never navigates.
- Tab / Shift+Tab move through elements inside the canvas, and past the first or last element the browser moves focus on, so the
  editor is not a keyboard trap. Toolbar buttons use a roving tab stop with Left/Right/Home/End.
- Zoom (25% to 400% of "fit", plus "actual size") is applied to the drawing through the DOM, never as an inline `style` attribute,
  so the strict CSP (no `unsafe-inline` styles) holds. The same applies to the context menu position.
- Alignment with one element goes to the card's safe area (existing behaviour of the inspector); with two or more it goes to the
  edges or centre lines of the whole selection. Distribute needs three.
- Ctrl+1 and similar browser shortcuts are not used; "Actual size" is a toolbar button only.

### D9. Announcements
A polite live region (also visible as a status line above the preview) says what happened: "Undone: move Holder name", "Pasted
Logo.", "Locked: Photo.", "Holder name is required: hide it or move it instead.", why Ctrl+S did nothing, and so on.

## Not done
- Group / ungroup (D1) and a saved lock (D2): need a template schema change.
- Browser-level end-to-end tests of the interactions: the web package tests run in Node without a DOM. The logic is covered by unit
  tests of the pure modules, and the markup (toolbar, menu, panel, canvas states, CSP-safe output) by server-render tests.
