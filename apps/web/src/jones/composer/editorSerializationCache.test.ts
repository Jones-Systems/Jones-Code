/* oxlint-disable t3code/no-mock-soup-in-tests -- legacy Jones test */
import { Schema } from "@tiptap/pm/model";
import { expect, it, vi } from "vite-plus/test";

import { serializeEditorDoc } from "@t3tools/client-runtime/composer-editor/rich-text-doc";
import { createEditorSerializationCache } from "./editorSerializationCache";

vi.mock(import("@t3tools/client-runtime/composer-editor/rich-text-doc"), { spy: true });

const schema = new Schema({
  nodes: {
    doc: { content: "paragraph+" },
    paragraph: { content: "text*" },
    text: {},
  },
});
const doc = (text: string) =>
  schema.node("doc", null, [schema.node("paragraph", null, schema.text(text))]);

it("serializes once per document identity and retains only the current document", () => {
  const read = createEditorSerializationCache();
  const first = doc("first");
  const second = doc("second");
  vi.mocked(serializeEditorDoc).mockClear();
  const firstMap = read(first);
  expect(read(first)).toBe(firstMap);
  expect(serializeEditorDoc).toHaveBeenCalledTimes(1);
  expect(read(second).value).toBe("second");
  expect(read(first)).toEqual(firstMap);
  expect(serializeEditorDoc).toHaveBeenCalledTimes(3);
  expect(read(doc("first"))).toEqual(firstMap);
  expect(serializeEditorDoc).toHaveBeenCalledTimes(4);
});

it("keeps independent per-editor last entries while sharing immutable serializer output", () => {
  const first = createEditorSerializationCache();
  const second = createEditorSerializationCache();
  const sharedDoc = doc("shared");
  const otherDoc = doc("other");
  vi.mocked(serializeEditorDoc).mockClear();
  const sharedMap = first(sharedDoc);
  expect(sharedMap.value).toBe("shared");
  expect(second(sharedDoc)).toBe(sharedMap);
  expect(serializeEditorDoc).toHaveBeenCalledTimes(2);
  expect(first(otherDoc).value).toBe("other");
  expect(serializeEditorDoc).toHaveBeenCalledTimes(3);
  expect(second(sharedDoc)).toBe(sharedMap);
  expect(serializeEditorDoc).toHaveBeenCalledTimes(3);
  expect(first(sharedDoc)).toBe(sharedMap);
  expect(serializeEditorDoc).toHaveBeenCalledTimes(4);
  expect(second(sharedDoc)).toBe(sharedMap);
  expect(serializeEditorDoc).toHaveBeenCalledTimes(4);
});
