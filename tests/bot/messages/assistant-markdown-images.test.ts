import { describe, expect, it, vi } from "vitest";
import { collectAssistantImagePaths, sendAssistantMarkdownImages } from "../../../src/bot/messages/assistant-markdown-images.js";

const { read } = vi.hoisted(() => ({ read: vi.fn() }));
vi.mock("../../../src/config.js", () => ({ config: { bot: { messageFormatMode: "markdown" } } }));
vi.mock("../../../src/opencode/client.js", () => ({ opencodeClient: { file: { read } } }));

describe("assistant Markdown images", () => {
  it("accepts relative images and references, not literal code, URLs, or traversal", () => {
    expect(collectAssistantImagePaths([
      "![Chart](./chart.png) ![duplicate](chart.png) ![Report][ref]",
      "`![Example](code.png)` ![Remote](https://example.com/remote.png)",
      "![Absolute](/home/photo.png) ![Traversal](%2e%2e/secret.png) ![Dot](.ssh/image.png)",
      "",
      "[ref]: reports/with%20space.jpg",
    ].join("\n"))).toEqual(["chart.png", "reports/with space.jpg"]);
  });

  it("bounds delivery and stops after the session changes", async () => {
    expect(collectAssistantImagePaths(Array.from({ length: 6 }, (_, i) => `![x](${i}.png)`).join(" "))).toHaveLength(4);
    let current = true;
    read.mockImplementationOnce(async () => {
      current = false;
      return { data: { type: "binary", encoding: "base64", content: "/9j/AA==" } };
    });
    const api = { sendPhoto: vi.fn() };
    await sendAssistantMarkdownImages(api, 1, "/project", "![a](a.jpg) ![b](b.jpg)", () => current);
    expect(read).toHaveBeenCalledWith({ directory: "/project", path: "a.jpg" });
    expect(api.sendPhoto).not.toHaveBeenCalled();
  });
});
