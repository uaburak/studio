// The web build's stand-in for the canvas post workspace (apps/desktop src/renderer/features/
// post-editor/workspace.tsx), which carries Wecra's editor: Wecra is closed source and must not be
// served from a public origin, and its canvas needs the Mac's fonts and drafts. The web app opens
// every post in the detail view instead (lib/platform.ts `canvasEditor: false`), so this is never
// rendered; it only keeps the lazy import of post-detail.tsx resolvable.
export function PostWorkspace(): null {
  return null;
}
