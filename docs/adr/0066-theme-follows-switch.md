# ADR 0066: Components style dark mode only through theme tokens

Recommended option taken under the owner's standing permission.

Tailwind's `dark:` variant is media-based and ignores the app's Light/Dark/System switch. Components must use token classes (`bg-panel`, `text-ink`, `border-ink`, status tokens), which `globals.css` redefines under `.dark` and `.theme-system`. `theme-matrix.test.tsx` forbids `dark:` variants in components and checks 4.5:1 contrast for every switch x OS combination.
