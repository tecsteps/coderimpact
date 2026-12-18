import { describe, expect, it } from "vitest";
import { indexFixture } from "./helpers";
import { keywordsFor, scopeCompletions, symbolAt, wordAt, wordsOf } from "../src/lib/lang/editorIntel";

describe("editor IntelliSense", async () => {
  const { index } = await indexFixture("typescript");
  const slug = "app/src/slug.ts";
  const main = "app/src/main.ts";

  it("completes locals and parameters of the current function first", () => {
    // Line 5: inside make(title), after `const lower`.
    const items = scopeCompletions(index, slug, "typescript", 6, "l");
    const lower = items.find((i) => i.name === "lower");
    expect(lower?.detail).toBe("local");
    // `trimmed` belongs to normalize(), not to make().
    expect(scopeCompletions(index, slug, "typescript", 6, "t").some((i) => i.name === "trimmed")).toBe(false);
    expect(scopeCompletions(index, slug, "typescript", 6, "t").find((i) => i.name === "title")?.boost).toBe(4);
  });

  it("completes declarations from other files of the project, and keywords", () => {
    const items = scopeCompletions(index, main, "typescript", 4, "n");
    expect(items.find((i) => i.name === "normalize")?.detail).toBe("slug.ts");
    expect(scopeCompletions(index, main, "typescript", 4, "re").some((i) => i.name === "return" && i.kind === "keyword")).toBe(true);
  });

  it("adds words of the text being edited, but not the word being typed", () => {
    const items = scopeCompletions(index, main, "typescript", 4, "fooB", "const fooBar = 1; fooB");
    expect(items.some((i) => i.name === "fooBar" && i.kind === "text")).toBe(true);
    expect(items.some((i) => i.name === "fooB")).toBe(false);
  });

  it("finds what a name refers to, across files", () => {
    const info = symbolAt(index, main, 4, 37, "normalize");
    expect(info?.defs[0].path).toBe(slug);
    expect(info?.signature).toContain("normalize");
    // A name the index cannot place by position still resolves by name.
    expect(symbolAt(index, main, 99, 0, "Slugger")?.defs[0].path).toBe(slug);
    expect(symbolAt(index, main, 4, 0, "doesNotExist")).toBeNull();
  });

  it("reads words around the cursor", () => {
    expect(wordAt("  return normalize(x)", 12)).toEqual({ word: "normalize", from: 9, to: 18 });
    expect(wordAt("$this->count", 9)?.word).toBe("count");
    expect(wordAt("$count = 1", 2)?.word).toBe("$count");
    expect(wordAt("a + 1", 3)).toBeNull();
    expect(wordsOf("ab abc abcd abc")).toEqual(["abc", "abcd"]);
    expect(keywordsFor("tsx")).toContain("interface");
  });
});

import { topLevel } from "../src/lib/local/fileOps";
import { followPath } from "../src/lib/local/fileOps";

describe("tree file operations", () => {
  it("keeps the open file in view after a rename or move", () => {
    expect(followPath("src/a.ts", "src/a.ts", "src/b.ts")).toBe("src/b.ts");
    expect(followPath("src/x/a.ts", "src/x", "lib/x")).toBe("lib/x/a.ts");
    expect(followPath("src/xy/a.ts", "src/x", "lib/x")).toBe("src/xy/a.ts");
  });

  it("acts on a folder once, not again on what is inside it", () => {
    expect(topLevel(["src", "src/a.ts", "lib/b.ts", "lib/b.ts"])).toEqual(["src", "lib/b.ts"]);
  });
});
