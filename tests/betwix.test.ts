import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  classifyBlogFile,
  countTypstProseWords,
  parseTypstDocumentMeta,
  setTypstDraftFlag,
} from "../src/shared/typstMeta";
import { loadConfig } from "../src/server/config";
import {
  deleteLocalImageAsset,
  listBlogFiles,
  restoreLocalImageAsset,
  saveLocalImageAsset,
} from "../src/server/blog";
import { reflowTypstProse } from "../src/shared/typstWrap";
import { threeWayMergeText } from "../src/server/merge";
import { checkTypstGrammar } from "../src/server/grammar";
import { buildMediaInventory } from "../src/server/media";
import { commitAndPushBlog, getGitStatus, runBlogDeploy } from "../src/server/workflow";
import {
  buildResolvedAnchorFromRange,
  computeInlineDiff,
  resolveReviewAnchor,
  resolveReviewItems,
} from "../src/shared/reviewAnchor";
import {
  addReviewItems,
  addReviewReply,
  clearResolvedReviews,
  deleteReviewItem,
  getDocumentReviews,
  HttpError,
  listReviewSummaries,
  MalformedReviewFileError,
  updateReviewItem,
} from "../src/server/reviews";
import { BlogFileWatcher } from "../src/server/watcher";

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
    const sample = `= Prereque knowledge

At the beggining of the story, modern embbedings models use a catagory.
`;
    const sampleRes = await checkTypstGrammar(cfg, sample, "content/sample.typ");
    const sampleWords = sampleRes.lints.map((l) => l.problemText);
    expect(sampleWords).toContain("embbedings");
    expect(sampleWords).toContain("catagory");
    for (const l of sampleRes.lints) {
      expect(sample.slice(l.from, l.to)).toBe(l.problemText);
    }

    if (!hasBlogRepo) return;
    const collectionsSrc = fs.readFileSync(
      path.join(cfg.blogRoot, "content", "collections.typ"),
      "utf8"
    );
    const res = await checkTypstGrammar(cfg, collectionsSrc, "content/collections.typ");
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

  test("reflowTypstProse cleanly reflows ragged paragraphs without sawtooth orphans", () => {
    const ragged = `Some words have multiple meanings. For example,
take the word _bat_. To get the semantic meaning of _bat_ you need some context. Are we
dealing with a baseball _bat_ or a echo locating flying mouse? The semantics of a word
might be dictated by other parts of a text, and might change over time. Character growth
in a story is a good example of this.

- First bullet item that is pretty long and should wrap nicely with a two-space
  hanging indent across lines without creating ugly short orphan lines.
`;
    const wrapped = reflowTypstProse(ragged, 80);
    const lines = wrapped.trim().split("\n");
    // Paragraph should reflow smoothly (no 1-word orphan lines like "Are we" or "a word")
    expect(lines).not.toContain("Are we");
    expect(lines).not.toContain("a word");
    for (const l of lines) {
      expect(l.length).toBeLessThanOrEqual(80);
    }
    // Must be idempotent
    expect(reflowTypstProse(wrapped, 80)).toBe(wrapped);

    // Must preserve #html.elem blocks & fenced code untouched on real blog posts
    if (hasBlogRepo) {
      const musicSrc = fs.readFileSync(
        path.join(cfg.blogRoot, "content", "what-music-does-decision-gemini-like.typ"),
        "utf8"
      );
      const wrappedMusic = reflowTypstProse(musicSrc, 80);
      expect(wrappedMusic).toContain('#html.elem("figure", attrs: (class: "viz viz-prompt"), {');
      expect(wrappedMusic).toContain("QUESTIONS = {");
      expect(reflowTypstProse(wrappedMusic, 80)).toBe(wrappedMusic);
    }
  });

  test("saveLocalImageAsset writes to assets/<slug>/ and generates #image(...) snippet", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "betwix-img-test-"));
    try {
      const tmpCfg = { ...cfg, blogRoot: tmpRoot };
      const fakePng = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

      // Clipboard screenshot with generic name -> timestamped paste-*.png
      const pasted = saveLocalImageAsset(tmpCfg, {
        postSlug: "collections",
        bytes: fakePng,
        originalName: "image.png",
        contentType: "image/png",
      });
      expect(pasted.localPath).toMatch(/^assets\/collections\/paste-\d{8}-\d{6}\.png$/);
      expect(pasted.typstSnippet).toBe(`#image("/${pasted.localPath}", alt: "")`);
      expect(fs.existsSync(path.join(tmpRoot, pasted.localPath))).toBe(true);

      // Named file preserves name and deduplicates on collision
      const named1 = saveLocalImageAsset(tmpCfg, {
        postSlug: "collections",
        bytes: fakePng,
        originalName: "My Diagram.png",
        contentType: "image/png",
      });
      expect(named1.localPath).toBe("assets/collections/my-diagram.png");
      expect(named1.typstSnippet).toBe('#image("/assets/collections/my-diagram.png", alt: "")');

      const named2 = saveLocalImageAsset(tmpCfg, {
        postSlug: "collections",
        bytes: fakePng,
        originalName: "My Diagram.png",
        contentType: "image/png",
      });
      expect(named2.localPath).toBe("assets/collections/my-diagram-2.png");

      // Deleting pasted images works and cleans up empty directories; restore brings them back
      const del1 = deleteLocalImageAsset(tmpCfg, named2.localPath);
      expect(del1.deleted).toBe(true);
      expect(fs.existsSync(path.join(tmpRoot, named2.localPath))).toBe(false);

      restoreLocalImageAsset(tmpCfg, named2.localPath, fakePng);
      expect(fs.existsSync(path.join(tmpRoot, named2.localPath))).toBe(true);

      // Deleting all files in assets/collections cleans up the empty directory
      deleteLocalImageAsset(tmpCfg, pasted.localPath);
      deleteLocalImageAsset(tmpCfg, named1.localPath);
      deleteLocalImageAsset(tmpCfg, named2.localPath);
      expect(fs.existsSync(path.join(tmpRoot, "assets/collections"))).toBe(false);

      // Rejects deleting outside assets/ or non-image files
      expect(() => deleteLocalImageAsset(tmpCfg, "content/collections.typ")).toThrow();
      expect(() => deleteLocalImageAsset(tmpCfg, "assets/collections/data.js")).toThrow();

      // Rejects non-image types
      expect(() =>
        saveLocalImageAsset(tmpCfg, {
          postSlug: "collections",
          bytes: fakePng,
          originalName: "script.exe",
          contentType: "application/octet-stream",
        })
      ).toThrow();
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("threeWayMergeText produces inline VS Code blocks for incoming changes and conflicts", async () => {
    const base = [
      "= Intro",
      "",
      "First paragraph written by Liam.",
      "",
      "== Details",
      "",
      "Second paragraph here.",
      "",
    ].join("\n");

    const ours = base.replace("First paragraph written by Liam.", "First paragraph edited by Liam.");
    const theirs = base.replace("Second paragraph here.", "Second paragraph updated by an agent.");

    const clean = await threeWayMergeText({ base, ours, theirs });
    expect(clean.hasConflicts).toBe(false);
    expect(clean.conflictCount).toBe(0);
    expect(clean.cleanIncomingCount).toBe(1);
    // Liam's own edit stays cleanly in place without markers
    expect(clean.inlineContent).toContain("First paragraph edited by Liam.");
    // Agent's incoming change is wrapped in VS Code-style inline Incoming markers
    expect(clean.inlineContent).toContain("<<<<<<< Current (Yours)\nSecond paragraph here.\n=======\nSecond paragraph updated by an agent.\n>>>>>>> Incoming (Disk)");
    // Auto-merged output cleanly combines both
    expect(clean.autoMergedContent).toContain("First paragraph edited by Liam.");
    expect(clean.autoMergedContent).toContain("Second paragraph updated by an agent.");

    // Overlapping edit on the exact same line -> Conflict block
    const theirsConflict = base.replace(
      "First paragraph written by Liam.",
      "First paragraph changed on disk."
    );
    const conflict = await threeWayMergeText({ base, ours, theirs: theirsConflict });
    expect(conflict.hasConflicts).toBe(true);
    expect(conflict.conflictCount).toBe(1);
    expect(conflict.inlineContent).toContain(
      "<<<<<<< Current Change (Conflict)\nFirst paragraph edited by Liam.\n=======\nFirst paragraph changed on disk.\n>>>>>>> Incoming Change (Conflict)"
    );
  });
});

describe("Temporary RSS feed on deploy", () => {
  function makeBlog({ twylaScript = "#!/bin/sh\n", favoritesDraft = false } = {}) {
    const blogRoot = fs.mkdtempSync(path.join(os.tmpdir(), "betwix-rss-"));
    const write = (rel: string, body: string) => {
      const abs = path.join(blogRoot, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, body);
    };
    const page = (slug: string, args: string, html = "<article></article>") => {
      write(`content/${slug}.typ`, `#set document(${args})\n`);
      write(`public/${slug}/index.html`, html);
    };
    write("content/main.typ", '#set document(title: "My Blog", description: "Notes")\n');
    write("content/about/main.typ", '#set document(title: "About", kind: "section")\n');
    write("content/favorites/main.typ", `#set document(title: "Favorites", kind: "section", draft: ${favoritesDraft})\n`);
    write("public/favorites/index.html", "<article></article>");
    page("old", 'title: "Old", date: datetime(year: 2026, month: 8, day: 7), kind: "post"');
    page(
      "new",
      'title: "Q&A <b>", description: "Say \\"hi\\"", date: datetime(year: 2026, month: 11, day: 13), kind: "post", draft: false'
    );
    page("wip", 'title: "WIP", kind: "post", draft: true');
    // Draft state the source parser can't see, only the built page.
    page("computed", 'title: "Computed", kind: "post", draft: is-draft', '<div class="draft-banner">');
    write("twyla", twylaScript);
    fs.chmodSync(path.join(blogRoot, "twyla"), 0o755);
    return {
      cfg: { ...cfg, blogRoot, twylaBin: path.join(blogRoot, "twyla"), wranglerCmd: "echo" },
      feed: path.join(blogRoot, "public/rss.xml"),
      cleanup: () => fs.rmSync(blogRoot, { recursive: true, force: true }),
    };
  }

  test("production feed lists published posts newest-first and never drafts", async () => {
    const blog = makeBlog();
    try {
      const res = await runBlogDeploy(blog.cfg, "production");
      expect(res.ok).toBe(true);
      const xml = fs.readFileSync(blog.feed, "utf8");
      expect([...xml.matchAll(/<guid>(.*?)<\/guid>/g)].map((m) => m[1])).toEqual([
        "https://blog.lwarfield.dev/favorites/",
        "https://blog.lwarfield.dev/new/",
        "https://blog.lwarfield.dev/old/",
      ]);
      expect(xml).toContain("<title>My Blog</title>");
      expect(xml).toContain("<title>Q&amp;A &lt;b&gt;</title>");
      expect(xml).toContain("<description>Say &quot;hi&quot;</description>");
      expect(xml).toContain("<pubDate>Fri, 13 Nov 2026 12:00:00 GMT</pubDate>");
    } finally {
      blog.cleanup();
    }
  });

  test("favorites is dated by its last commit, or its mtime when edited since", async () => {
    const blog = makeBlog();
    const file = path.join(blog.cfg.blogRoot, "content/favorites/main.typ");
    const git = (...args: string[]) =>
      Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
        cwd: blog.cfg.blogRoot,
      });
    const feedAfterDeploy = async () => {
      expect((await runBlogDeploy(blog.cfg, "production")).ok).toBe(true);
      return fs.readFileSync(blog.feed, "utf8");
    };
    try {
      git("init");
      git("add", "content");
      expect(git("commit", "-m", "x", "--date=2026-12-10T11:00:00-07:00").exitCode).toBe(0);
      expect(await feedAfterDeploy()).toContain("<pubDate>Thu, 10 Dec 2026 18:00:00 GMT</pubDate>");

      fs.appendFileSync(file, "More!\n");
      const edited = new Date("2026-12-20T00:00:00Z");
      fs.utimesSync(file, edited, edited);
      expect(await feedAfterDeploy()).toContain("<pubDate>Sun, 20 Dec 2026 00:00:00 GMT</pubDate>");
    } finally {
      blog.cleanup();
    }
  });

  test("extra pages are left out while they are drafts", async () => {
    const blog = makeBlog({ favoritesDraft: true });
    try {
      expect((await runBlogDeploy(blog.cfg, "production")).ok).toBe(true);
      expect(fs.readFileSync(blog.feed, "utf8")).not.toContain("/favorites/");
    } finally {
      blog.cleanup();
    }
  });

  test("staging deploys ship no feed, even one left over from production", async () => {
    const blog = makeBlog();
    try {
      fs.writeFileSync(blog.feed, "stale");
      expect((await runBlogDeploy(blog.cfg, "staging")).ok).toBe(true);
      expect(fs.existsSync(blog.feed)).toBe(false);
    } finally {
      blog.cleanup();
    }
  });

  test("defers to a feed generated by twyla itself", async () => {
    const blog = makeBlog({ twylaScript: "#!/bin/sh\nprintf native > public/rss.xml\n" });
    try {
      expect((await runBlogDeploy(blog.cfg, "production")).ok).toBe(true);
      expect(fs.readFileSync(blog.feed, "utf8")).toBe("native");
    } finally {
      blog.cleanup();
    }
  });
});

describe("Agent reviews (Google Docs-style comments & suggestions)", () => {
  test("resolves quote anchors with exact, disambiguated, whitespace-wrapped, and outdated handling", () => {
    const doc = [
      "= Draft Post",
      "",
      "This blog powered by twyla.",
      "I use typst here and also typst over here.",
      "And delete",
      "  asset from the Github repo.",
    ].join("\n");

    // Exact match
    const exact = resolveReviewAnchor(doc, { quote: "This blog powered by twyla" });
    expect(exact).not.toBeNull();
    expect(exact!.line).toBe(3);
    expect(exact!.matchType).toBe("exact");
    expect(doc.slice(exact!.from, exact!.to)).toBe("This blog powered by twyla");

    // Disambiguate duplicate "typst" via `before`
    const secondByContext = resolveReviewAnchor(doc, {
      quote: "typst",
      before: "and also ",
    });
    expect(secondByContext).not.toBeNull();
    expect(doc.slice(secondByContext!.from - 9, secondByContext!.to)).toBe("and also typst");

    // Disambiguate duplicate across lines via `lineHint`
    const dupDoc = "typst first\n\nmiddle\n\ntypst second\n";
    const byHint = resolveReviewAnchor(dupDoc, { quote: "typst", lineHint: 5 });
    expect(byHint).not.toBeNull();
    expect(byHint!.line).toBe(5);

    // Whitespace-flexible match survives 80-col line wrapping
    const wrapped = resolveReviewAnchor(doc, {
      quote: "And delete asset from the Github repo.",
    });
    expect(wrapped).not.toBeNull();
    expect(wrapped!.matchType).toBe("whitespace");
    expect(wrapped!.line).toBe(5);
    expect(wrapped!.endLine).toBe(6);
    expect(doc.slice(wrapped!.from, wrapped!.to)).toBe("And delete\n  asset from the Github repo.");

    // Document-level comments are not outdated; missing quotes are marked outdated
    const resolved = resolveReviewItems(doc, [
      {
        id: "c1",
        kind: "comment",
        status: "open",
        author: "Gemini",
        comment: "Overall verdict",
        anchor: null,
        createdAt: "2026-12-26T00:00:00.000Z",
        replies: [],
      },
      {
        id: "s1",
        kind: "suggestion",
        status: "open",
        author: "Gemini",
        comment: "Missing word",
        anchor: { quote: "text that no longer exists" },
        replacement: "fixed text",
        createdAt: "2026-12-26T00:00:00.000Z",
        replies: [],
      },
    ]);
    expect(resolved[0].outdated).toBe(false);
    expect(resolved[0].resolvedAnchor).toBeNull();
    expect(resolved[1].outdated).toBe(true);
    expect(resolved[1].resolvedAnchor).toBeNull();
  });

  test("computeInlineDiff isolates minimal word-level insertions, deletions, and replacements", () => {
    expect(
      computeInlineDiff("This blog powered by twyla", "This blog is powered by twyla")
    ).toEqual([
      { type: "equal", text: "This blog " },
      { type: "ins", text: "is " },
      { type: "equal", text: "powered by twyla" },
    ]);

    expect(computeInlineDiff("with a my favorite", "with my favorite")).toEqual([
      { type: "equal", text: "with " },
      { type: "del", text: "a " },
      { type: "equal", text: "my favorite" },
    ]);

    expect(computeInlineDiff("really should be used", "really shouldn't be used")).toEqual([
      { type: "equal", text: "really " },
      { type: "del", text: "should" },
      { type: "ins", text: "shouldn't" },
      { type: "equal", text: " be used" },
    ]);
  });

  test("review store persists CRUD, replies, summaries, hand-written JSON, and cleanup", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "betwix-reviews-test-"));
    try {
      const tmpCfg = { ...cfg, blogRoot: tmpRoot };
      fs.mkdirSync(path.join(tmpRoot, "content"), { recursive: true });
      fs.writeFileSync(
        path.join(tmpRoot, "content", "demo.typ"),
        "This blog powered by twyla.\n\nA normally vendored tool.\n",
        "utf8"
      );

      // Add overall comment + suggestion with alternatives + outdated suggestion
      const added = addReviewItems(tmpCfg, "content/demo.typ", [
        {
          kind: "comment",
          author: "Gemini",
          title: "Overall Verdict",
          category: "overall",
          severity: "high",
          anchor: null,
          comment: "Strong voice, needs a clearer ending.",
        },
        {
          kind: "suggestion",
          author: "Gemini",
          category: "word-choice",
          severity: "high",
          anchor: { quote: "normally vendored", lineHint: 3 },
          replacement: "off-the-shelf",
          alternatives: ["commercial", "vendor-supplied"],
          comment: "Vendored usually means copied dependencies.",
        },
        {
          kind: "suggestion",
          author: "Gemini",
          anchor: { quote: "nonexistent phrase" },
          replacement: "something",
          comment: "Should be flagged outdated.",
        },
      ]);

      expect(added.created.length).toBe(3);
      expect(added.outdatedIds).toEqual([added.created[2].id]);
      expect(added.created[1].resolvedAnchor?.line).toBe(3);
      expect(added.created[1].alternatives).toEqual(["commercial", "vendor-supplied"]);

      // Suggestion without anchor.quote is rejected
      expect(() =>
        addReviewItems(tmpCfg, "content/demo.typ", [
          { kind: "suggestion", comment: "Bad", replacement: "x", anchor: null },
        ])
      ).toThrow();

      // Summaries reflect open counts
      const summaries = listReviewSummaries(tmpCfg);
      expect(summaries).toEqual([
        {
          documentPath: "content/demo.typ",
          open: 3,
          suggestions: 2,
          comments: 1,
          high: 2,
          resolved: 0,
        },
      ]);

      // Reply + accept + reopen + clear resolved
      const sugId = added.created[1].id;
      const afterReply = addReviewReply(tmpCfg, "content/demo.typ", sugId, {
        author: "Liam",
        text: "Good catch, going with off-the-shelf.",
      });
      expect(afterReply.items.find((i) => i.id === sugId)!.replies.length).toBe(1);

      const afterAccept = updateReviewItem(tmpCfg, "content/demo.typ", sugId, {
        status: "accepted",
        appliedReplacement: "off-the-shelf",
      });
      expect(afterAccept.items.find((i) => i.id === sugId)!.status).toBe("accepted");
      expect(afterAccept.items.find((i) => i.id === sugId)!.resolvedAt).toBeDefined();

      const afterClear = clearResolvedReviews(tmpCfg, "content/demo.typ");
      expect(afterClear.items.length).toBe(2);

      // Delete remaining items -> removes sidecar JSON file cleanly
      for (const it of afterClear.items) {
        deleteReviewItem(tmpCfg, "content/demo.typ", it.id);
      }
      expect(
        fs.existsSync(path.join(tmpRoot, ".betwix/reviews/content/demo.typ.json"))
      ).toBe(false);

      // Forgiving loader handles minimal hand-written JSON array with shorthand fields
      const handWrittenPath = path.join(tmpRoot, ".betwix/reviews/content/demo.typ.json");
      fs.mkdirSync(path.dirname(handWrittenPath), { recursive: true });
      fs.writeFileSync(
        handWrittenPath,
        JSON.stringify([
          {
            quote: "This blog powered by twyla",
            replacement: "This blog is powered by twyla",
            comment: "Missing verb.",
            severity: "critical",
          },
        ]),
        "utf8"
      );
      const loaded = getDocumentReviews(tmpCfg, "content/demo.typ");
      expect(loaded.items.length).toBe(1);
      expect(loaded.items[0].kind).toBe("suggestion");
      expect(loaded.items[0].severity).toBe("high");
      expect(loaded.items[0].resolvedAnchor?.line).toBe(1);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("BlogFileWatcher emits reviews_changed when .betwix/reviews is created dynamically", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "betwix-watch-reviews-"));
    const watcher = new BlogFileWatcher();
    try {
      fs.mkdirSync(path.join(tmpRoot, "content"), { recursive: true });
      const events: Array<{ type: string; path?: string }> = [];
      watcher.subscribe((ev) => events.push(ev));
      watcher.start(tmpRoot);

      // Create .betwix/reviews/content/post.typ.json AFTER watcher started
      const reviewDir = path.join(tmpRoot, ".betwix", "reviews", "content");
      fs.mkdirSync(reviewDir, { recursive: true });
      await new Promise((r) => setTimeout(r, 80));
      fs.writeFileSync(
        path.join(reviewDir, "post.typ.json"),
        JSON.stringify({ version: 1, documentPath: "content/post.typ", items: [] }),
        "utf8"
      );

      // Wait for 120ms debounce + fs.watch delivery
      await new Promise((r) => setTimeout(r, 350));
      expect(events.some((e) => e.type === "reviews_changed")).toBe(true);
    } finally {
      watcher.stop();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("rejects contradictory context, prefers wrapped context match over bare exact match, flags ambiguous quotes, and guards paragraph breaks/ReDoS", () => {
    // Contradictory context on a single remaining match -> outdated (null)
    const editedDoc = "The cat chased its own shadow.\n";
    expect(
      resolveReviewAnchor(editedDoc, {
        quote: "its",
        before: "The dog wagged ",
        after: " tail",
      })
    ).toBeNull();

    // One-sided contradiction: `after` matches (" tail") while `before` contradicts -> must NOT match
    const partialContraDoc = "See its tail first.\n\nThe dog wagged their tail.\n";
    expect(
      resolveReviewAnchor(partialContraDoc, {
        quote: "its",
        before: "The dog wagged ",
        after: " tail",
        lineHint: 3,
      })
    ).toBeNull();

    // Far hint-only short match (lineHint 402 vs "bits" on line 1) -> rejected (null)
    const farHintDoc = "Only bits on line 1.\n" + "filler line\n".repeat(410);
    expect(resolveReviewAnchor(farHintDoc, { quote: "its", lineHint: 402 })).toBeNull();

    // Comments keep unique quote anchored even if surrounding `before`/`after` text changed,
    // while suggestions still require context to match strictly.
    const editedNeighborDoc = "Changed intro. Unique commented phrase. Changed outro.\n";
    const [commentAfterNeighborEdit, suggestionAfterNeighborEdit] = resolveReviewItems(
      editedNeighborDoc,
      [
        {
          id: "c_keep",
          kind: "comment",
          status: "open",
          author: "Gemini",
          comment: "Keep anchored",
          anchor: { quote: "Unique commented phrase.", before: "Old intro. " },
          createdAt: "2026-12-26T00:00:00.000Z",
          replies: [],
        },
        {
          id: "s_strict",
          kind: "suggestion",
          status: "open",
          author: "Gemini",
          comment: "Strict",
          anchor: { quote: "Unique commented phrase.", before: "Old intro. " },
          replacement: "Replaced.",
          createdAt: "2026-12-26T00:00:00.000Z",
          replies: [],
        },
      ]
    );
    expect(commentAfterNeighborEdit.outdated).toBe(false);
    expect(commentAfterNeighborEdit.resolvedAnchor?.matchedText).toBe("Unique commented phrase.");
    expect(suggestionAfterNeighborEdit.outdated).toBe(true);

    // Live mapped range updates cleanly when typing inside a commented span
    const liveDoc = '#image("/assets/p/a.png", alt: "Screenshot")\n';
    const liveMapped = buildResolvedAnchorFromRange(liveDoc, 0, liveDoc.length - 1);
    expect(liveMapped?.matchedText).toBe('#image("/assets/p/a.png", alt: "Screenshot")');
    expect(liveMapped?.line).toBe(1);

    // Whitespace-only `before: " "` still matches after reflow turns space into newline
    const wsBeforeDoc = "Previous line\nword here.\n";
    const wsBeforeRes = resolveReviewAnchor(wsBeforeDoc, { quote: "word", before: " " });
    expect(wsBeforeRes).not.toBeNull();
    expect(wsBeforeRes!.line).toBe(2);

    // Long posts with >200 occurrences still resolve the right later match
    const longDoc = Array.from({ length: 260 }, (_, i) => `line ${i + 1} the item`).join("\n") + "\n";
    const lateMatch = resolveReviewAnchor(longDoc, {
      quote: "the",
      before: "line 251 ",
      lineHint: 251,
    });
    expect(lateMatch).not.toBeNull();
    expect(lateMatch!.line).toBe(251);

    // Wrapped match with matching context + lineHint beats unrelated exact match elsewhere
    const wrappedDoc = [
      "Betwix adds agent",
      "reviews for posts.",
      "",
      "Later we mention agent reviews again.",
    ].join("\n");
    const preferred = resolveReviewAnchor(wrappedDoc, {
      quote: "agent reviews",
      before: "Betwix adds ",
      after: " for posts.",
      lineHint: 1,
    });
    expect(preferred).not.toBeNull();
    expect(preferred!.line).toBe(1);
    expect(preferred!.endLine).toBe(2);
    expect(preferred!.matchType).toBe("whitespace");
    expect(preferred!.ambiguous).toBe(false);

    // Ambiguous duplicate with no hints sets ambiguous: true
    const ambigDoc = "typst here and typst there.\n";
    const ambig = resolveReviewAnchor(ambigDoc, { quote: "typst" });
    expect(ambig).not.toBeNull();
    expect(ambig!.ambiguous).toBe(true);

    // Paragraph breaks are NOT crossed by single-space quotes
    const paraDoc = "foo\n\nbar\n";
    expect(resolveReviewAnchor(paraDoc, { quote: "foo bar" })).toBeNull();
    // Explicit blank line in quote still matches across paragraph break
    expect(resolveReviewAnchor(paraDoc, { quote: "foo\n\nbar" })).not.toBeNull();

    // Leading whitespace does not cause quadratic backtracking on 50,000 spaces
    const start = performance.now();
    const res = resolveReviewAnchor(" ".repeat(50_000), { quote: "  neverfound" });
    const elapsedMs = performance.now() - start;
    expect(res).toBeNull();
    expect(elapsedMs).toBeLessThan(200);

    // CRLF documents resolve to exact LF offsets matching CodeMirror
    const crlfDoc = "line one\r\nline two\r\nfix teh typo\r\n";
    const [crlfResolved] = resolveReviewItems(crlfDoc, [
      {
        id: "r1",
        kind: "suggestion",
        status: "open",
        author: "Agent",
        comment: "typo",
        anchor: { quote: "teh" },
        replacement: "the",
        createdAt: "2026-12-26T00:00:00.000Z",
        replies: [],
      },
    ]);
    const lfDoc = crlfDoc.replace(/\r\n/g, "\n");
    expect(crlfResolved.resolvedAnchor).not.toBeNull();
    expect(
      lfDoc.slice(crlfResolved.resolvedAnchor!.from, crlfResolved.resolvedAnchor!.to)
    ).toBe("teh");
    expect(crlfResolved.resolvedAnchor!.line).toBe(3);

    // Emoji surrogate pairs and accented words stay intact in inline diffs
    expect(computeInlineDiff("Hi 😀!", "Hi 😁!")).toEqual([
      { type: "equal", text: "Hi " },
      { type: "del", text: "😀" },
      { type: "ins", text: "😁" },
      { type: "equal", text: "!" },
    ]);
    expect(computeInlineDiff("a café", "a cafés")).toEqual([
      { type: "equal", text: "a " },
      { type: "del", text: "café" },
      { type: "ins", text: "cafés" },
    ]);
  });

  test("malformed review JSON is never overwritten or deleted, and validation returns typed HttpErrors", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "betwix-reviews-malformed-"));
    try {
      const tmpCfg = { ...cfg, blogRoot: tmpRoot };
      fs.mkdirSync(path.join(tmpRoot, "content"), { recursive: true });
      fs.writeFileSync(path.join(tmpRoot, "content", "a.typ"), "Hello typst and typst.\n", "utf8");
      fs.writeFileSync(path.join(tmpRoot, "content", "b.typ"), "Good post.\n", "utf8");

      // Valid review on b.typ
      addReviewItems(tmpCfg, "content/b.typ", [
        { kind: "comment", comment: "Nice!", anchor: null },
      ]);

      // Malformed JSON (trailing comma) on a.typ
      const badPath = path.join(tmpRoot, ".betwix", "reviews", "content", "a.typ.json");
      fs.mkdirSync(path.dirname(badPath), { recursive: true });
      const badContent = '{"version": 1, "documentPath": "content/a.typ", "items": [{"kind":"comment","comment":"keep me"},]}\n';
      fs.writeFileSync(badPath, badContent, "utf8");

      // GET reports parseError instead of silently returning []
      const loaded = getDocumentReviews(tmpCfg, "content/a.typ");
      expect(loaded.items).toEqual([]);
      expect(loaded.parseError).toContain("Malformed review file");

      // Summaries skip malformed a.typ but still return valid b.typ
      expect(listReviewSummaries(tmpCfg).map((s) => s.documentPath)).toEqual(["content/b.typ"]);

      // All mutations refuse with MalformedReviewFileError (409) and leave the file intact
      expect(() =>
        addReviewItems(tmpCfg, "content/a.typ", [{ kind: "comment", comment: "x", anchor: null }])
      ).toThrow(MalformedReviewFileError);
      expect(() => deleteReviewItem(tmpCfg, "content/a.typ", "nonexistent")).toThrow(
        MalformedReviewFileError
      );
      expect(() => clearResolvedReviews(tmpCfg, "content/a.typ")).toThrow(
        MalformedReviewFileError
      );
      expect(fs.readFileSync(badPath, "utf8")).toBe(badContent);

      // Remove malformed file and test strict POST / PATCH / DELETE validation & status codes
      fs.unlinkSync(badPath);

      // Ambiguous quote reported in ambiguousIds
      const addedAmbig = addReviewItems(tmpCfg, "content/a.typ", [
        {
          kind: "suggestion",
          anchor: { quote: "typst" },
          replacement: "Typst",
          comment: "Capitalize",
        },
      ]);
      expect(addedAmbig.ambiguousIds).toEqual([addedAmbig.created[0].id]);
      const id = addedAmbig.created[0].id;

      // Strict POST rejects missing replacement and capitalized kind
      const expectHttpStatus = (fn: () => unknown, status: number) => {
        try {
          fn();
          throw new Error(`Expected HttpError(${status}), but did not throw`);
        } catch (err) {
          expect(err).toBeInstanceOf(HttpError);
          expect((err as HttpError).status).toBe(status);
        }
      };

      expectHttpStatus(
        () =>
          addReviewItems(tmpCfg, "content/a.typ", [
            { kind: "suggestion", anchor: { quote: "Hello" }, comment: "no replacement" },
          ]),
        400
      );
      expectHttpStatus(
        () =>
          addReviewItems(tmpCfg, "content/a.typ", [
            {
              kind: "Suggestion" as unknown as "suggestion",
              anchor: { quote: "Hello" },
              replacement: "Hi",
              comment: "bad case",
            },
          ]),
        400
      );
      expectHttpStatus(
        () => addReviewItems(tmpCfg, "../escape.typ", [{ kind: "comment", comment: "x" }]),
        400
      );
      expectHttpStatus(
        () => addReviewItems(tmpCfg, "content/missing.typ", [{ kind: "comment", comment: "x" }]),
        404
      );

      // Strict PATCH validation rejects bad inputs without corrupting disk
      const beforePatch = fs.readFileSync(badPath, "utf8");
      expectHttpStatus(() => updateReviewItem(tmpCfg, "content/a.typ", id, { anchor: {} }), 400);
      expectHttpStatus(() => updateReviewItem(tmpCfg, "content/a.typ", id, { anchor: null }), 400);
      expectHttpStatus(
        () => updateReviewItem(tmpCfg, "content/a.typ", id, { status: "acceptd" }),
        400
      );
      expectHttpStatus(
        () => updateReviewItem(tmpCfg, "content/a.typ", id, { alternatives: "not-array" }),
        400
      );
      expect(fs.readFileSync(badPath, "utf8")).toBe(beforePatch);

      // title: null clears title cleanly without throwing TypeError
      updateReviewItem(tmpCfg, "content/a.typ", id, { title: "Temp" });
      const cleared = updateReviewItem(tmpCfg, "content/a.typ", id, { title: null });
      expect(cleared.items[0].title).toBeUndefined();

      // Deleting missing ID throws 404 without deleting the file
      expectHttpStatus(() => deleteReviewItem(tmpCfg, "content/a.typ", "no_such_id"), 404);
      expect(fs.existsSync(badPath)).toBe(true);

      // Hand-written file: missing replacement stays undefined (never silently becomes deletion ""),
      // and prepending an item doesn't change the existing item's fallback ID
      fs.writeFileSync(
        badPath,
        JSON.stringify([{ kind: "suggestion", anchor: { quote: "Hello" }, comment: "oops" }]),
        "utf8"
      );
      const firstRead = getDocumentReviews(tmpCfg, "content/a.typ");
      expect(firstRead.items[0].replacement).toBeUndefined();
      const origId = firstRead.items[0].id;

      fs.writeFileSync(
        badPath,
        JSON.stringify([
          { kind: "comment", comment: "Prepended comment" },
          { kind: "suggestion", anchor: { quote: "Hello" }, comment: "oops" },
        ]),
        "utf8"
      );
      const secondRead = getDocumentReviews(tmpCfg, "content/a.typ");
      expect(secondRead.items[1].id).toBe(origId);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("BlogFileWatcher keeps emitting events after review directory is deleted and recreated", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "betwix-watch-recreate-"));
    const watcher = new BlogFileWatcher();
    try {
      const tmpCfg = { ...cfg, blogRoot: tmpRoot };
      fs.mkdirSync(path.join(tmpRoot, "content"), { recursive: true });
      fs.writeFileSync(path.join(tmpRoot, "content", "post.typ"), "Hello world.\n", "utf8");

      const events: Array<{ type: string; path?: string }> = [];
      watcher.subscribe((ev) => events.push(ev));
      watcher.start(tmpRoot);

      // 1) Create first review
      const first = addReviewItems(tmpCfg, "content/post.typ", [
        { kind: "comment", comment: "First", anchor: null },
      ]);
      await new Promise((r) => setTimeout(r, 250));
      expect(events.some((e) => e.type === "reviews_changed")).toBe(true);

      // 2) Delete last review -> removes .betwix/reviews/content/
      deleteReviewItem(tmpCfg, "content/post.typ", first.created[0].id);
      await new Promise((r) => setTimeout(r, 250));
      expect(fs.existsSync(path.join(tmpRoot, ".betwix/reviews/content"))).toBe(false);

      // 3) Recreate review file
      const second = addReviewItems(tmpCfg, "content/post.typ", [
        { kind: "comment", comment: "Second", anchor: null },
      ]);
      await new Promise((r) => setTimeout(r, 250));

      // 4) Edit the recreated file AGAIN — watcher must NOT be deaf!
      events.length = 0;
      addReviewReply(tmpCfg, "content/post.typ", second.created[0].id, {
        author: "Liam",
        text: "Still watching!",
      });
      await new Promise((r) => setTimeout(r, 300));
      expect(events.some((e) => e.type === "reviews_changed")).toBe(true);
    } finally {
      watcher.stop();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("commitAndPushBlog excludes .betwix/ reviews whether gitignored or not, and getGitStatus stays clean", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "betwix-commit-exclude-"));
    const git = (...args: string[]) =>
      Bun.spawnSync(
        [
          "git",
          "-c",
          "user.name=t",
          "-c",
          "user.email=t@example.com",
          "-c",
          "commit.gpgsign=false",
          ...args,
        ],
        { cwd: tmpRoot }
      );
    try {
      const tmpCfg = { ...cfg, blogRoot: tmpRoot };
      git("init");
      fs.mkdirSync(path.join(tmpRoot, "content"), { recursive: true });
      fs.writeFileSync(path.join(tmpRoot, "content", "post.typ"), "Hello.\n", "utf8");
      addReviewItems(tmpCfg, "content/post.typ", [
        { kind: "comment", comment: "Private editorial note", anchor: null },
      ]);

      // Case 1: .betwix/ NOT gitignored (unborn HEAD -> initial commit)
      const commit1 = await commitAndPushBlog(tmpCfg, { message: "Add post", push: false });
      expect(commit1.ok).toBe(true);

      const committed1 = git("ls-tree", "-r", "--name-only", "HEAD").stdout.toString();
      expect(committed1).toContain("content/post.typ");
      expect(committed1).not.toContain(".betwix/");

      // getGitStatus treats untracked .betwix/ as clean
      const status1 = await getGitStatus(tmpCfg);
      expect(status1.clean).toBe(true);

      // Case 2: .betwix/ IS gitignored (existing HEAD -> follow-up commit must succeed!)
      fs.writeFileSync(path.join(tmpRoot, ".gitignore"), ".betwix/\n", "utf8");
      fs.writeFileSync(path.join(tmpRoot, "content", "post.typ"), "Hello world.\n", "utf8");
      const commit2 = await commitAndPushBlog(tmpCfg, { message: "Update post", push: false });
      expect(commit2.ok).toBe(true);

      const committed2 = git("ls-tree", "-r", "--name-only", "HEAD").stdout.toString();
      expect(committed2).toContain(".gitignore");
      expect(committed2).not.toContain(".betwix/");
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
