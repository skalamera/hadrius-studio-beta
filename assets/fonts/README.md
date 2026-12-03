# Fonts shipped with Hadrius Studio

## Satoshi (the Hadrius app's `--font-sans`)

| File | Use | Source |
|---|---|---|
| `satoshi-400.woff2`, `satoshi-500.woff2`, `satoshi-700.woff2` | Drawn screens (`tools/motion-drawn.mjs` `defaultDrawnFonts()`): embedded by trusted code as `data:` fonts, so the drawn HTML itself never loads a font | `hadrius_frontend/packages/print-templates/public/` at frontend commit `7647eb43d261` (files last changed in `71e6a43f5ec9`, 2026-10-30); byte-identical to `apps/pantheon-catalog/public/fonts/satoshi/` |
| `Satoshi-Regular.otf`, `Satoshi-Medium.otf`, `Satoshi-Bold.otf` | Motion player and classic renderer (served by `/motion/fonts/<file>`) | Added with the Hadrius Academy rebrand (commit `d945757`) |

SHA-256 of the woff2 copies:

- `satoshi-400.woff2` 50dca57f0b77918e0fb7dac998c3f5ef6b0c2a29657da97658a04f98ac532fc5
- `satoshi-500.woff2` af02a72246f53ad49c44a591921edbd39ec8258a03d8cc2e0532aa1e497e85b4
- `satoshi-700.woff2` 353a7fbfb4475f0c31470a7449226006cb64211c71055ca9db860a8acdaa9f68

License: Satoshi is designed by Indian Type Foundry and distributed by Fontshare under the **ITF Free Font License (FFL)**
(Fontshare's API names it `itf_ffl`). It is free for personal and commercial use, including web, video and app
embedding; the font files may not be sold on their own. The license text is not included in the frontend repository;
the authoritative text is at <https://www.fontshare.com/licenses/itf-ffl> (font page: <https://www.fontshare.com/fonts/satoshi>).
The Hadrius app loads the same family from `https://api.fontshare.com/v2/css?f[]=satoshi@700,500,400`
(`packages/ui/src/page_elements/FontLinks.tsx`).

## Inter (not shipped)

The app's font stack is `"Satoshi", "Inter", ui-sans-serif, system-ui, sans-serif` (`packages/ui/styles/theme.css`):
Inter is only a fallback for glyphs Satoshi lacks, and the app loads it from Google Fonts. The frontend repo has an
Inter variable font only in `apps/pantheon-catalog/public/fonts/inter/` without its license file (Inter is SIL OFL 1.1),
so it is not copied here; drawn screens fall back to the system sans-serif for any glyph Satoshi lacks.
