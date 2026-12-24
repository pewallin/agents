import { mkdtempSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { sendPicture } from "./picture-response.js";

function answer(file: string | null | undefined): { status: number; headers: Record<string, string>; body?: Buffer } {
  const got: { status: number; headers: Record<string, string>; body?: Buffer } = { status: 0, headers: {} };
  const response = {
    writeHead(status: number, headers: Record<string, string>) { got.status = status; got.headers = headers; return response; },
    end(body?: Buffer) { got.body = body; },
  };
  sendPicture(response as unknown as ServerResponse, file);
  return got;
}

it("hands out pictures alone, and a drawing that runs nothing", () => {
  const folder = mkdtempSync(join(tmpdir(), "picture-"));
  try {
    const file = (name: string) => { writeFileSync(join(folder, name), "<svg/>"); return join(folder, name); };
    const drawing = answer(file("logo.SVG"));
    expect(drawing.status).toBe(200);
    expect(drawing.headers["Content-Type"]).toBe("image/svg+xml");
    expect(drawing.headers["Content-Security-Policy"]).toContain("sandbox");
    expect(String(drawing.body)).toBe("<svg/>");
    const large = file("large.png");
    truncateSync(large, 32 * 1024 * 1024 + 1);
    for (const none of [null, undefined, file("notes.txt"), file("png"), join(folder, "gone.png"), large]) expect(answer(none).status).toBe(404);
  } finally { rmSync(folder, { recursive: true, force: true }); }
});
