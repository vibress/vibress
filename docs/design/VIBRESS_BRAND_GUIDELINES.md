# Vibress — Open Press Brand Guidelines

**Version:** 1.0 · **Design status:** owner-approved · **Date:** 2026-12-01

The Open Press symbol replaces all prior V-shaped platform marks. It expresses open-source publishing: the open frame is the platform; the stepped content block represents structured editorial content moving from creation to publication. The proposed tagline is “Content without limits.” It is optional, not a product guarantee.

## Canonical assets

![Open Press](../../assets/brand/open-press-duotone.svg)

All source paths are in [assets/brand](../../assets/brand/README.md). SVG is authoritative; raster derivatives must match the original silhouette. No gradients, bevels, shadows, strokes, skew, stretching, recoloring outside approved variants, or RTL mirroring.

| Asset | Application |
| --- | --- |
| open-press-black.svg | Light surfaces, monochrome |
| open-press-white.svg | Dark surfaces, monochrome |
| open-press-duotone.svg | Light surfaces, brand accent |
| open-press-duotone-inverse.svg | Dark surfaces, brand accent |
| open-press-blue.svg | Single-color marketing on light surfaces |
| open-press-adaptive.svg | System color scheme; browser favicon |

## Geometry and spacing

- SVG viewBox: 0 0 64 64; visible bounds: x=6–58, y=8–56 (52 × 48 units).
- Frame thickness: 12 units. Minimum vertical gap between frame and content block: 5 units. Both modules use native quadratic Bézier curves. Do not alter either path.
- Reserve a recommended clear area of at least 8 units beyond the visible bounds on all sides (one eighth of the design grid); the default viewBox has 6 horizontal and 8 vertical units of internal margin, so add external clearance as needed.
- Minimum recommended icon canvas: 16 CSS px for favicon, 20 px for compact UI, 24 px for default navigation, 48 px for standalone brand presentation. Use SVG; check actual rasterization at 1× and 2×. Avoid shrinking a full lockup into a favicon.

## Palette

| Token | Hex | Role |
| --- | --- | --- |
| Ink | #090A0F | Primary dark mark |
| Paper | #FFFFFF | Primary inverse mark |
| Electric | #087BF4 | Accent on light surfaces |
| Sky | #54A9FF | Accent on dark surfaces |

Use neutral working surfaces and existing semantic tokens. Do not apply brand blue indiscriminately to controls, or substitute it for success/error/warning semantics. Verify text and interactive contrast independently. Select a contrasting logo variant on solid, uncluttered surfaces.

## Typography and lockups

Inter / Inter Display SemiBold is the approved direction for the Latin wordmark; preserve the approved lowercase spelling “vibress” in formal lockups. Use “Vibress” in prose. Use the existing localized admin text system for navigation, headings, and Arabic. A custom wordmark has not been commissioned. For horizontal compositions, keep the icon before the wordmark in LTR and use a single unmirrored mark in RTL; do not reverse the letters of the Latin wordmark. Maintain at least 8 grid units between the visible icon and text. For stacked compositions, center the icon above the wordmark with equivalent clearance. Use the outlined [horizontal lockup](../../assets/brand/open-press-lockup-duotone.svg) or [stacked lockup](../../assets/brand/open-press-stacked-duotone.svg) where a fixed brand composition is required. Both are available in monochrome and duotone light/dark versions.

## Product implementation

- The shared admin mark follows the actual .dark application theme, not OS preference. Browser favicon uses the OS-adaptive monochrome variant independently.
- Keep platform branding separate from tenant publication logos, favicons, uploaded assets, theme identity and white-label settings. Do not migrate or rewrite publication data.
- Use decorative marks with empty alt text beside an accessible name. A standalone brand image requires a meaningful accessible name. Preserve keyboard focus and current navigation semantics.
- Test at 320, 390, 768 and desktop widths; light and dark; Arabic RTL and English LTR. Verify correct asset URLs under /admin/, no broken images, and no horizontal overflow. Run admin typecheck/build and relevant UI tests before release.

## Governance

Changes to canonical geometry, palette, wordmark, or usage require owner approval. Design approval does not establish trademark clearance. Do not assert legal registration, user testing, or release qualification without evidence. Historical screenshots may retain the previous mark.
