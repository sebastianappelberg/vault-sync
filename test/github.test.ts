import { describe, expect, it } from "vitest";
import { httpOver, parseRepository } from "../src/github/http";
import { keyTemplateUrl, syncKeyUrl } from "../src/github/keyTemplate";

describe("key template URL", () => {
  it("pre-fills name, owner, expiry and Contents: read and write", () => {
    const url = new URL(syncKeyUrl("someone", "notes", "Tablet"));
    expect(url.origin + url.pathname).toBe("https://github.com/settings/personal-access-tokens/new");
    expect(url.searchParams.get("name")).toBe("Forge Vault Sync Tablet");
    expect(url.searchParams.get("target_name")).toBe("someone");
    expect(url.searchParams.get("expires_in")).toBe("366");
    expect(url.searchParams.get("contents")).toBe("write");
    expect(url.searchParams.get("description")).toContain("Only select repositories");
  });

  it("clamps the name and expiry to GitHub's limits", () => {
    const url = new URL(keyTemplateUrl({ name: "x".repeat(60), expiresIn: 900, permissions: {} }));
    expect(url.searchParams.get("name")).toHaveLength(40);
    expect(url.searchParams.get("expires_in")).toBe("366");
  });
});

describe("parseRepository", () => {
  it("accepts owner/name and GitHub URLs", () => {
    for (const input of ["a-b/c.d", "https://github.com/a-b/c.d", "https://github.com/a-b/c.d.git", "git@github.com:a-b/c.d.git"]) {
      expect(parseRepository(input)).toEqual({ owner: "a-b", repo: "c.d" });
    }
    expect(parseRepository("nope")).toBeNull();
  });
});

describe("httpOver", () => {
  it("reads the response text only when asked, and only once", async () => {
    let reads = 0;
    const buffer = new Uint8Array([1, 2, 3]).buffer;
    const http = httpOver(async () => ({
      status: 200,
      headers: {},
      arrayBuffer: buffer,
      get text(): string {
        reads++;
        return "decoded";
      },
    }));
    const response = await http({ url: "https://example.invalid/" });
    expect(response.arrayBuffer).toBe(buffer);
    expect(reads).toBe(0);
    expect(response.text).toBe("decoded");
    expect(response.text).toBe("decoded");
    expect(reads).toBe(1);
  });

  it("gives an empty text for a body that can't be decoded", async () => {
    const http = httpOver(async () => ({
      status: 200,
      headers: {},
      arrayBuffer: new ArrayBuffer(0),
      get text(): string {
        throw new Error("not text");
      },
    }));
    expect((await http({ url: "https://example.invalid/" })).text).toBe("");
  });
});
