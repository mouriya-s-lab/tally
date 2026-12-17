import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { failedStoreDir, moveToFailedDir, storeDir } from "./record.ts";

describe("evidence record path safety", () => {
  test("storeDir, failedStoreDir, and moveToFailedDir reject traversal and separator segments", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "ghc-record-safe-"));
    try {
      const safeRef = { repo: { owner: "acme", name: "app.v2" }, number: 42 };
      expect(failedStoreDir(safeRef)).toEndWith(join("ghc", "failed", "acme", "app.v2", "42"));
      expect(storeDir(safeRef)).toEndWith(join("ghc", "acme", "app.v2", "42"));

      const badRefs = [
        { repo: { owner: "../evil", name: "app" }, number: 1 },
        { repo: { owner: "acme", name: "a/b" }, number: 1 },
        { repo: { owner: "acme", name: "a\\b" }, number: 1 },
        { repo: { owner: "acme", name: ".." }, number: 1 },
        { repo: { owner: "", name: "app" }, number: 1 },
        { repo: { owner: "acme", name: "." }, number: 1 },
      ];
      for (const bad of badRefs) {
        expect(() => failedStoreDir(bad)).toThrow(/unsafe path segment/);
        expect(() => storeDir(bad)).toThrow(/unsafe path segment/);
      }
      await expect(moveToFailedDir(safeRef, "../escape", tmp)).rejects.toThrow(/unsafe path segment/);
      await expect(moveToFailedDir(safeRef, "bad/id", tmp)).rejects.toThrow(/unsafe path segment/);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
