import { describe, expect, it } from "vitest";
import { createChatMessage, type NewChatMessage } from "../domain";
import { presentRows } from "./conversation";

function row(fields: Partial<NewChatMessage> & Pick<NewChatMessage, "role" | "content">) {
  return createChatMessage({
    id: "message-1",
    threadId: "thread-1",
    personaId: "persona-1",
    createdAt: 1,
    seq: 1,
    ...fields,
  });
}

describe("composer attachments in presented rows", () => {
  it("decodes an attached image into the provider message", () => {
    const messages = presentRows([
      row({
        role: "user",
        content: "見て",
        metadata: { attachments: [{ dataUrl: "data:image/png;base64,QUJD", mimeType: "image/png", name: "a.png" }] },
      }),
    ], "");
    expect(messages).toHaveLength(1);
    expect(messages[0]?.content).toBe("見て");
    expect(messages[0]?.images).toEqual([{ mimeType: "image/png", data: "QUJD" }]);
  });

  it("drops entries that are not image data URLs instead of sending them", () => {
    const messages = presentRows([
      row({
        role: "user",
        content: "見て",
        metadata: {
          attachments: [
            { dataUrl: "data:text/plain;base64,QUJD", mimeType: "text/plain", name: "a.txt" },
            { dataUrl: "https://example.invalid/a.png", mimeType: "image/png", name: "b.png" },
            { name: "c.png" },
          ],
        },
      }),
    ], "");
    expect(messages[0]?.images).toBeUndefined();
  });

  it("leaves rows without attachments imageless", () => {
    const messages = presentRows([row({ role: "user", content: "こんにちは" })], "");
    expect(messages[0]?.images).toBeUndefined();
  });
});
