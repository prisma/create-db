import Editor, { loader, type Monaco } from "@monaco-editor/react";
import * as monaco from "monaco-editor/editor";
import "monaco-editor/features/register.all";

// The editor is part of this app's own build. Without this, the wrapper loads
// it from a public CDN. Load this module in the browser only: Monaco needs
// `window`.
window.MonacoEnvironment = {
  getWorker: () =>
    new Worker(
      new URL("monaco-editor/editor/editor.worker.js", import.meta.url),
      { type: "module" }
    ),
};
// `monaco-editor/editor` leaves out the built-in languages, which the page
// doesn't use: it registers its own, `prisma`.
loader.config({ monaco: monaco as unknown as Monaco });

export default Editor;
