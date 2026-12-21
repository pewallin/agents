import { describe, expect, it } from "vitest";
import { attachedPaths, attachmentBlocks, attachmentsFromURIs, readAttachment, shownAttachments } from "./attachments";

describe("attachments", () => {
  it("reads a pasted image with a picture of it", async () => {
    const image = await readAttachment(new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" }));
    expect(image).toMatchObject({ kind: "image", name: "shot.png", mimeType: "image/png", data: "iVBORw==" });
    expect(image.preview).toBe("data:image/png;base64,iVBORw==");
  });

  it("takes files named by file:// URIs as they are", () => {
    expect(attachmentsFromURIs("file:///Users/p/My%20Shot.png\r\nhttps://example.com\nfile:///tmp/notes.md")).toMatchObject([
      { kind: "image", name: "My Shot.png", path: "/Users/p/My Shot.png" },
      { kind: "file", name: "notes.md", path: "/tmp/notes.md" },
    ]);
  });

  it("sends an image as an image when the agent takes images, else as a link to a saved copy", async () => {
    const image = await readAttachment(new File([new Uint8Array([1, 2, 3])], "a.png", { type: "image/png" }));
    const [file] = attachmentsFromURIs("file:///code/app/README.md");
    const saved: string[] = [];
    const save = async (attachment: { name: string }) => { saved.push(attachment.name); return `/tmp/x/${attachment.name}`; };
    expect(await attachmentBlocks([image, file], { image: true, embeddedContext: false }, save)).toEqual([
      { type: "image", mimeType: "image/png", data: "AQID" },
      { type: "resource_link", uri: "file:///code/app/README.md", name: "README.md" },
    ]);
    expect(saved).toEqual([]);
    expect(await attachmentBlocks([image], { image: false, embeddedContext: false }, save)).toEqual([
      { type: "resource_link", uri: "file:///tmp/x/a.png", name: "a.png", mimeType: "image/png" },
    ]);
    expect(saved).toEqual(["a.png"]);
  });

  it("sends a small text file as its text when the agent takes embedded files", async () => {
    const note = await readAttachment(new File(["The word is PELICAN.\n"], "secret.txt", { type: "text/plain" }));
    expect(await attachmentBlocks([note], { image: true, embeddedContext: true }, async () => "/never")).toEqual([
      { type: "resource", resource: { uri: "pasted:secret.txt", mimeType: "text/plain", text: "The word is PELICAN.\n" } },
    ]);
  });
});

describe("files a message names as @paths", () => {
  it("shows a pasted image as the message's attachment, not as text", () => {
    expect(attachedPaths("menat till tråden @/Users/p/.agents/agents-next/attachments/a-x1/Pasted_image_12_14_01.png")).toEqual({
      text: "menat till tråden",
      attachments: [{ kind: "image", name: "Pasted_image_12_14_01.png", path: "/Users/p/.agents/agents-next/attachments/a-x1/Pasted_image_12_14_01.png" }],
    });
  });

  it("leaves other @words and paths as they are", () => {
    expect(attachedPaths("ask @peter about /tmp/notes.md and @/tmp/notes.md").attachments).toEqual([]);
  });

  it("shows a picked element's details file and picture as one entry named after it", () => {
    const [details, picture, other] = attachmentsFromURIs(
      "file:///Users/me/.agents/agents-next/attachments/a-pick-3f9c1a2/SaveButton.md\nfile:///Users/me/.agents/agents-next/attachments/a-pick-3f9c1a2/SaveButton.png\nfile:///code/app/README.md",
    );
    expect(shownAttachments([details!, picture!, other!])).toEqual([
      { pick: { name: "SaveButton", details, picture } },
      { single: other },
    ]);
    // In either order, and without its picture.
    expect(shownAttachments([picture!, details!])).toEqual([{ pick: { name: "SaveButton", details, picture } }]);
    expect(shownAttachments([details!])).toEqual([{ pick: { name: "SaveButton", details } }]);
  });

  it("takes a picture the agent's history keeps by its bytes as the pick's", () => {
    const details = { kind: "file", name: "SaveButton.md", path: "/Users/me/.agents/agents-next/attachments/a-pick-1/SaveButton.md" };
    const picture = { kind: "image", name: "", data: "AQID" };
    expect(shownAttachments([picture, details])).toEqual([{ pick: { name: "SaveButton", details, picture } }]);
  });

  it("knows a pick sent by its bytes by the picture of the same name beside it", () => {
    const details = { kind: "file", name: "SaveButton.md", data: "IyBT" };
    const picture = { kind: "image", name: "SaveButton.png", data: "AQID" };
    const notes = { kind: "file", name: "notes.md", data: "IyBO" };
    expect(shownAttachments([details, picture, notes])).toEqual([
      { pick: { name: "SaveButton", details, picture } },
      { single: notes },
    ]);
  });

  it("leaves markdown files and pictures that are no pick as they are", () => {
    const [readme, shot] = attachmentsFromURIs("file:///code/app/README.md\nfile:///code/app/shot.png");
    expect(shownAttachments([readme!, shot!])).toEqual([{ single: readme }, { single: shot }]);
  });
});
