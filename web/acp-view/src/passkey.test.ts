import { describe, expect, it } from "vitest";
import { passkeyFailure, passkeyName } from "./passkey";

describe("a device's passkey", () => {
  it("is called what the device asks its user with", () => {
    expect(passkeyName("Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X)")).toBe("Face ID");
    expect(passkeyName("Mozilla/5.0 (Linux; Android 10; K)")).toBe("a Passkey");
  });

  it("that was not used says why in a line of its own", () => {
    expect(passkeyFailure(new DOMException("x", "NotAllowedError"))).toBe("the passkey was not given.");
    expect(passkeyFailure(new TypeError("Load failed"))).toBe("no answer.");
    expect(passkeyFailure(new Error("It changed. Look at it again."))).toBe("It changed. Look at it again.");
  });
});
