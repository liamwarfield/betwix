import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  classifyBlogFile,
  countTypstProseWords,
  parseTypstDocumentMeta,
  setTypstDraftFlag,
} from "../src/shared/typstMeta";
import { loadConfig } from "../src/server/config";
import { listBlogFiles, wrapLinesWithBlogScript } from "../src/server/blog";
import { checkTypstGrammar } from "../src/server/grammar";
import { buildMediaInventory } from "../src/server/media";

const cfg = loadConfig();
const hasBlogRepo = fs.existsSync(path.join(cfg.blogRoot, "content", "main.typ"));

describe("Typst metadata & classification", () => {
  test("classifies home, posts, sections, templates, and styles", () => {
    expect(classifyBlogFile("content/main.typ")).toEqual({
      category: "home",
      slug: "home",
      previewUrl: "/",
    });
    expect(classifyBlogFile("content/layer-scope.typ")).toEqual({
      category: "post",
      slug: "layer-scope",
      previewUrl: "/layer-scope/",
    });
    expect(classifyBlogFile("content/ai-writing-policy/main.typ")).toEqual({
      category: "section",
      slug: "ai-writing-policy",
      previewUrl: "/ai-writing-policy/",
    });
    expect(classifyBlogFile("templates/lib.typ").category).toBe("template");
    expect(classifyBlogFile("sass/main.scss").category).toBe("style");
  });

  test("parses #set document(...) and toggles draft flag cleanly", () => {
    const sample = `#import "/templates/page.typ": *

#set document(
  title: "My Test Post",
  description: "A description.",
  date: datetime(year: 2026, month: 11, day: 26),
  kind: "post",
)
#show: page-template

Hello world!
`;
    const meta = parseTypstDocumentMeta(sample);
    expect(meta.title).toBe("My Test Post");
    expect(meta.description).toBe("A description.");
    expect(meta.date).toBe("2026-11-26");
    expect(meta.kind).toBe("post");
    expect(meta.draft).toBe(false);

    const asDraft = setTypstDraftFlag(sample, true);
    expect(parseTypstDocumentMeta(asDraft).draft).toBe(true);

    const backToPublished = setTypstDraftFlag(asDraft, false);
    expect(parseTypstDocumentMeta(backToPublished).draft).toBe(false);
  });
});

describe("Real blog repository integration", () => {
  test("lists real blog files with accurate metadata", () => {
    if (!hasBlogRepo) return;
    const files = listBlogFiles(cfg);
    expect(files.some((f) => f.path === "content/main.typ" && f.category === "home")).toBe(true);
    const layerScope = files.find((f) => f.path === "content/layer-scope.typ");
    expect(layerScope).toBeDefined();
    expect(layerScope!.meta.title).toContain("Layer Scope");
    expect(layerScope!.meta.date).toBe("2026-08-07");
    expect(layerScope!.wordCount).toBeGreaterThan(1000);

    const collections = files.find((f) => f.path === "content/collections.typ");
    expect(collections).toBeDefined();
    expect(collections!.meta.draft).toBe(true);
  });

  test("Harper Typst grammar check catches real typos with exact UTF-16 offsets", async () => {
    if (!hasBlogRepo) return;
    const collectionsSrc = fs.readFileSync(
      path.join(cfg.blogRoot, "content", "collections.typ"),
      "utf8"
    );
    const res = await checkTypstGrammar(cfg, collectionsSrc, "content/collections.typ");
    const words = res.lints.map((l) => l.problemText);
    expect(words).toContain("embbedings");
    expect(words).toContain("beggining");
    expect(words).toContain("catagory");
    // Every lint span must slice back to its exact problemText
    for (const l of res.lints) {
      expect(collectionsSrc.slice(l.from, l.to)).toBe(l.problemText);
    }

    // Emoji offset test: verify exact UTF-16 alignment after surrogate-pair emoji 😉
    const emojiSample = "Hello 😉 world christmas speling with GCP.\n";
    const emojiRes = await checkTypstGrammar(cfg, emojiSample, "content/test.typ");
    const christmasLint = emojiRes.lints.find((l) => l.problemText === "christmas");
    expect(christmasLint).toBeDefined();
    expect(emojiSample.slice(christmasLint!.from, christmasLint!.to)).toBe("christmas");
    expect(emojiRes.lints.some((l) => l.problemText === "speling")).toBe(true);
    // GCP should not be flagged (in default dictionary)
    expect(emojiRes.lints.some((l) => l.problemText === "GCP")).toBe(false);

    // Typst HTML blocks (#html.elem(...)) should not produce spellcheck lints
    const htmlSample = `#html.elem("figure", attrs: (class: "viz viz-prompt"), {
  html.elem("div", attrs: (class: "vp-card"), {
    html.elem("div", attrs: (class: "vp-part vp-persp"), {
      html.span(class: "vp-tag")[\`PERSPECTIVE\`]
    })
  })
})

Real prose with a speling mistake outside HTML.
`;
    const htmlRes = await checkTypstGrammar(cfg, htmlSample, "content/test.typ");
    expect(htmlRes.lints.map((l) => l.problemText)).toEqual(["speling"]);

    // Emoji & HTML block test on real Gemini Decision post (contains 😉 on line 69 and #html.elem blocks)
    const musicSrc = fs.readFileSync(
      path.join(cfg.blogRoot, "content", "what-music-does-decision-gemini-like.typ"),
      "utf8"
    );
    const musicRes = await checkTypstGrammar(
      cfg,
      musicSrc,
      "content/what-music-does-decision-gemini-like.typ"
    );
    for (const l of musicRes.lints) {
      expect(musicSrc.slice(l.from, l.to)).toBe(l.problemText);
      expect(["vp", "persp", "viz"]).not.toContain(l.problemText.toLowerCase());
    }
  });

  test("Media inventory discovers R2 clips.json entries and local-only assets", async () => {
    if (!hasBlogRepo) return;
    const inv = await buildMediaInventory(cfg, { verifySampleHeads: false });
    expect(inv.bucket).toBe("blog-media");
    // All 1,443 clips from clips.json should be discovered and paired with local mp3s
    const clipItems = inv.items.filter((i) =>
      i.r2Key?.startsWith("what-music-does-decision-gemini-like/catalog-20261112T012050Z/clips/")
    );
    expect(clipItems.length).toBe(1443);

    // Local-only images (e.g. layer-scope/*.png) should be marked local_only
    const layerScopeImg = inv.items.find(
      (i) => i.localPath === "assets/layer-scope/layer-scope.png"
    );
    expect(layerScopeImg).toBeDefined();
    expect(layerScopeImg!.status).toBe("local_only");
    expect(layerScopeImg!.referencedBy).toContain("content/layer-scope.typ");
  });

  test("wrap-lines.py bridge wraps long prose lines safely", async () => {
    if (!hasBlogRepo) return;
    const longLine =
      "This is a very long prose sentence written in Typst that should definitely be wrapped cleanly at eighty columns by the repository wrap-lines script without breaking anything.\n";
    const wrapped = await wrapLinesWithBlogScript(cfg, longLine);
    const lines = wrapped.trim().split("\n");
    expect(lines.length).toBeGreaterThan(1);
    for (const l of lines) {
      expect(l.length).toBeLessThanOrEqual(80);
    }
  });
});
