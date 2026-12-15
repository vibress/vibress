# Themes API

## Public

### `GET /api/content/v1/site`

Returns site metadata and the active theme identity + safe presentation settings (used by the Web Theme Host).

```json
{
  "site": {
    "title": "Vibress",
    "description": "Publishing Platform",
    "url": "https://example.com",
    "locale": "en",
    "socialLinks": [
      {
        "id": "instagram-1",
        "platform": "instagram",
        "label": "Vibress on Instagram",
        "url": "https://instagram.com/vibress",
        "iconUrl": "/social-icons/instagram.svg"
      }
    ]
  },
  "theme": {
    "themeId": "vibress-default",
    "settings": {
      "accentColor": "#2563eb",
      "contentWidth": 800,
      "showAuthor": true,
      "showPublicationDate": true,
      "showTags": true,
      "footerText": "All rights reserved.",
      "headerLayout": "standard"
    }
  }
}
```

No authentication required. Contains only presentation-safe settings — never secrets.

The additive `site.socialLinks` field is a publication-owned, ordered array of `{ id, platform, label, url, iconUrl }`. It defaults to `[]` when no profiles exist. Each `url` is validated HTTPS; each `iconUrl` references a locally hosted SVG. Existing clients can safely ignore this new field, while custom Liquid themes can access `site.socialLinks` directly. See the [owner guide](https://github.com/vibress/docs/blob/main/guides/administration/SOCIAL_LINKS_GUIDE.md) and [Liquid reference](https://github.com/vibress/docs/blob/main/guides/themes/templating.md).

The active theme is resolved from the request host's authoritative publication context. The response carries an internal `x-vibress-publication-id` header for the Web theme renderer; callers cannot select a publication by providing a raw publication ID. The JSON response shape is unchanged.

### Editing social profiles

Use the existing **staff Settings API** and `site.socialLinks` key, not the per-theme settings endpoint. Writes require an authenticated staff session, `settings.manage`, origin validation, and the authoritative publication context. Validation enforces HTTPS, valid platforms, unique link IDs and at most 20 entries. No database migration or new public write route is needed.

## Publication isolation

Admin routes require a staff session and the corresponding publication permission. Activations, saved settings, external theme installation, and deletion affect only that publication. Built-in themes remain shared, while newly installed external theme packages are stored in publication-scoped namespaces. Migration 0031 clones the old global active configuration and theme settings for existing publications; it does not physically duplicate legacy external theme packages.
Migration 0032 restores an inherited publication's active external-theme version where that legacy package still exists; it does not grant inactive or newly installed default-publication themes to other tenants. Legacy files remain shared and read-only until each publication installs a scoped copy. Replacing or deleting a default-publication theme version still referenced by another publication returns `THEME_SHARED_LEGACY_STORAGE` using the standard error envelope.

## Admin (`/api/admin/v1/themes`)

All admin theme endpoints require a staff session. `themes.read` for reads; `themes.manage` for activate/settings/preview. Unauthenticated → 401; lacking permission → 403.

### `GET /themes`

Lists registered themes with manifest, settings schema, and active state.

### `GET /themes/:id`

Single theme detail, including the installed theme's settings schema and an additive `settings` object containing the authorized publication's saved values merged with schema defaults. This works for inactive themes as well as the active one without activating them. Returns 404 `THEME_NOT_FOUND` for unknown or uninstalled themes. Requires `themes.read` and the authoritative publication context, not a caller-provided publication ID.

### `GET /themes/active`

Active theme identity + current settings.

### `POST /themes/:id/activate`

Activates a registered theme atomically. Validates manifest + API compatibility + settings defaults before persisting. On failure, the previously active theme remains unchanged.

Responses:

- 200 `{ theme: { themeId, themeVersion, settings, settingsSchemaVersion } }`
- 404 `THEME_NOT_FOUND` (unknown/invalid theme id)
- 400 `THEME_INVALID`, `THEME_INCOMPATIBLE`, `THEME_SETTINGS_INVALID`, `THEME_ACTIVATION_FAILED`

### `PATCH /themes/:id/settings`

Updates saved settings for a theme in the authorized publication. Admin's **Settings → Site → Themes → Settings** editor uses `GET /themes/:id` to initialize its draft and sends a plain `{ "settingKey": value }` JSON object here when the user saves. The Settings button appears before Delete in the theme card's actions.  If the theme is currently active, the active configuration is updated too. Body must be a JSON object matching the theme's settings schema. Server-side validation rejects unknown keys, wrong types, invalid enums, invalid hex colors, out-of-bounds numbers, and oversized strings.

- 200 `{ theme: { ... } }`
- 404 `THEME_NOT_FOUND` (theme not installed or unknown)
- 400 `THEME_SETTINGS_INVALID` / `VALIDATION_ERROR`

For clients that support optimistic concurrency, send the optional `X-Vibress-Theme-Version` and `X-Vibress-Theme-Schema-Version` request headers using the manifest values returned by `GET /themes/:id`. Both must be sent together. When the installed schema/version has changed, writes fail with **409 `THEME_SETTINGS_CONFLICT`** and clients should reload the editor. Existing clients without these headers continue to work.

### `POST /themes/:id/preview`

Creates a 15-minute preview token bound to the theme ID and the authenticated publication.

```json
{ "previewToken": "...", "expiresAt": "ISO", "themeId": "vibress-minimal" }
```

### `GET /themes/preview/:token`

Public-safe token resolution. Returns `{ themeId }` only when the request host resolves to the same publication as the token, or 404 when expired, invalid, or resolved for a different publication. Used by the Web preview middleware; the token-resolved response also includes the theme version, built-in flag, and publication-scoped presentation settings. The preview token is short-lived and must not be included in client-facing response headers or logged. Existing consumers can continue reading only `themeId`.

## Error Semantics

Stable codes: `THEME_NOT_FOUND`, `THEME_INVALID`, `THEME_INCOMPATIBLE`, `THEME_SETTINGS_INVALID`, `THEME_ACTIVATION_FAILED`, `VALIDATION_ERROR`. All errors include `requestId`.
