import { expect, it, vi } from "vitest";

vi.mock("monaco-editor/editor", () => ({ editor: { create: vi.fn() } }));
vi.mock("monaco-editor/features/register.all", () => ({}));

it("gives the editor wrapper the bundled Monaco, so nothing loads from a CDN", async () => {
  const { loader } = await import("@monaco-editor/react");
  const bundled = await import("monaco-editor/editor");
  await import("@/components/prismaSchemaEditor/SchemaCodeEditor");

  const monaco = await loader.init();

  expect(monaco.editor.create).toBe(bundled.editor.create);
  expect(document.querySelector("script[src]")).toBeNull();
});
