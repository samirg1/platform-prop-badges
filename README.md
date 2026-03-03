# Platform Prop Badges

A VS Code extension that adds a small icon before property names when they appear to be platform-specific.

- `🍎` for iOS-only props
- `🤖` for Android-only props
- `🌐` for Web-only props

The platform badges are rendered with SVG files via `before.contentIconPath` (not emoji text).

The extension inspects hover/JSDoc text from IntelliSense (`vscode.executeHoverProvider`) and looks for:

- `@platform ios|android|web`
- Phrases like `ios only`, `android only`, `web only`

If hover text is still a temporary placeholder like `(loading...)`, the extension retries automatically until docs are ready (or retry limit is reached).

Detection targets:

- JSX/TSX props in usage sites.
- JS/TS property declarations discovered via document symbols (for example interface/type/class/object properties).

Scan behavior:

- `scanScope = "paddedVisible"` scans the visible ranges plus configurable context lines.
- `scanScope = "file"` scans the whole file and avoids scroll-driven recomputes.

## Debug Visibility

To make startup and execution obvious while debugging:

- A toast appears on activation: `Platform Prop Badges activated.`
- Optional test badge `🧪` can be enabled to appear before every detected candidate.
- Verbose logs are written to the `Platform Prop Badges` output channel.

Use command: `Platform Prop Badges: Show Logs`.

## Settings

- `platformPropBadges.enabled` (default: `true`)
- `platformPropBadges.debounceMs` (default: `300`)
- `platformPropBadges.scanScope` (default: `"paddedVisible"`, options: `"paddedVisible" | "file"`)
- `platformPropBadges.visiblePaddingLines` (default: `120`)
- `platformPropBadges.loadingRetryMs` (default: `700`)
- `platformPropBadges.maxLoadingRetries` (default: `8`)
- `platformPropBadges.debugLogs` (default: `true`)
- `platformPropBadges.debugAlwaysShowBadge` (default: `false`)
- `platformPropBadges.debugShowActivationToast` (default: `true`)

## Command

- `Platform Prop Badges: Refresh`
- `Platform Prop Badges: Show Logs`

## Notes

- Targets JavaScript/TypeScript files (including React JSX/TSX).
- Detection is heuristic-based and depends on language-server hover text quality.
- `assets/ios.svg`, `assets/android.svg`, and `assets/web.svg` are derived from Font Awesome Free icons (CC BY 4.0).
