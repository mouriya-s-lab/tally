import { describe, expect, test } from "bun:test";
import { firstLine } from "./pr.ts";
import { parseRef } from "./ref.ts";
import { renderTreePrBody } from "./tree-pr.ts";

const repo = { owner: "acme", name: "app" };

describe("tree PR body", () => {
  test("declares the tree on line 1 and closes every listed issue on its own Closes line", () => {
    const root = { ref: { repo, number: 1 }, title: "Ship search" };
    const body = renderTreePrBody(root, [
      { issue: { repo, number: 2 }, note: "acme/app#20" },
      { issue: { repo, number: 4 }, note: "证据包 https://github.com/acme/app/issues/4#issuecomment-9" },
      { issue: { repo, number: 1 }, note: null },
    ]);
    expect(firstLine(body, { repo, number: 30 })).toEqual({ kind: "tree", root: root.ref });
    const closed = [...body.matchAll(/^Closes (\S+?)(?:（|$)/gm)].map((m) => parseRef(m[1] as string));
    expect(closed).toEqual([
      { repo, number: 2 },
      { repo, number: 4 },
      { repo, number: 1 },
    ]);
  });
});
