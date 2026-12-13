// Headless UI test runner for XRplorer.
//
// Loads the real ui/index.html + ui/app.js into headless Chrome, with the
// WebView2 IPC bridge replaced by an in-page stub, then executes the DOM
// test scripts in ui/tests/*.test.js. Each test script records its results in
// <pre id="test-results"> as JSON; this runner parses them from --dump-dom.
//
// Usage: node ui/tests/run-ui-tests.mjs [name-filter]

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const testsDir = dirname(fileURLToPath(import.meta.url));
const uiDir = join(testsDir, "..");

const chromeCandidates = [
  process.env.CHROME,
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
].filter(Boolean);
const chrome = chromeCandidates.find((p) => existsSync(p));
if (!chrome) {
  console.error("No Chrome/Edge executable found. Set CHROME=<path>.");
  process.exit(2);
}

const filter = process.argv[2] || "";
const testFiles = readdirSync(testsDir)
  .filter((f) => f.endsWith(".test.js"))
  .filter((f) => !filter || f.includes(filter))
  .sort();
if (testFiles.length === 0) {
  console.error("No *.test.js files found in ui/tests.");
  process.exit(2);
}

const indexHtml = readFileSync(join(uiDir, "index.html"), "utf8");
const appJs = readFileSync(join(uiDir, "app.js"), "utf8");
const stylesCss = readFileSync(join(uiDir, "styles.css"), "utf8");

// In-page stand-in for the WebView2 IPC bridge. Every command answers
// asynchronously (like the real host) with deterministic fixture data.
const ipcStub = `
(function () {
  const fixtureEntries = (dir) => ([
    { name: "alpha.txt", path: dir + "\\\\alpha.txt", isDir: false, size: 10, modifiedMs: 1, extension: "txt" },
    { name: "beta", path: dir + "\\\\beta", isDir: true, size: 0, modifiedMs: 1, extension: "" },
    { name: "doc.pdf", path: dir + "\\\\doc.pdf", isDir: false, size: 42, modifiedMs: 1, extension: "pdf" },
  ]);
  // In-memory stand-in for the Rust TagStore.
  const meta = new Map();
  const withMeta = (entries) => entries.map((e) => {
    const m = meta.get(e.path);
    return m ? { ...e, ...m } : e;
  });
  const allTags = () => [...new Set([...meta.values()].flatMap((m) => m.tags || []))].sort();
  function handle(req) {
    const { id, cmd, args } = req;
    const ok = (data) => ({ id, ok: true, data });
    switch (cmd) {
      case "init":
        return ok({
          drives: [{ path: "C:\\\\", label: "C:", freeBytes: 1e12, totalBytes: 2e12 }],
          homeDir: "C:\\\\Test",
          quickAccess: [],
          agentPort: null,
        });
      case "load_session":
        return ok(null);
      case "list_dir":
        return ok({
          entries: withMeta(fixtureEntries(args && args.path ? args.path : "C:\\\\Test")),
          freeBytes: 1e12,
          totalBytes: 2e12,
        });
      case "get_tags":
        return ok({ tags: allTags() });
      case "set_color": {
        for (const p of (args && args.paths) || []) {
          const m = meta.get(p) || {};
          if (args.color) m.color = args.color;
          else delete m.color;
          if (!m.color && !(m.tags || []).length) meta.delete(p);
          else meta.set(p, m);
        }
        return ok({ tags: allTags() });
      }
      case "add_tag": {
        for (const p of (args && args.paths) || []) {
          const m = meta.get(p) || {};
          m.tags = [...new Set([...(m.tags || []), args.tag])].sort();
          meta.set(p, m);
        }
        return ok({ tags: allTags() });
      }
      case "remove_tag": {
        for (const p of (args && args.paths) || []) {
          const m = meta.get(p) || {};
          m.tags = (m.tags || []).filter((t) => t !== args.tag);
          if (!m.color && !m.tags.length) meta.delete(p);
          else meta.set(p, m);
        }
        return ok({ tags: allTags() });
      }
      case "dir_stats":
        return ok({ size: 0, files: 0, dirs: 0, truncated: false, indexed: false });
      case "inspect_file": {
        const path = String((args && args.path) || "").toLowerCase();
        if (path.endsWith(".pdf")) return ok({ kind: "pdf", url: "about:blank" });
        if (path.endsWith(".txt")) return ok({ kind: "text", content: "hello", truncated: false, isHtml: false });
        return ok({ kind: "unsupported", reason: "stub" });
      }
      case "ai_chat":
        return ok({ text: '{"summary":"ok","actions":[]}' });
      case "recycle_list":
        return ok({
          items: [
            {
              id: "C:\\\\$Recycle.Bin\\\\S-1\\\\$IAAA.txt",
              name: "old.txt",
              originalPath: "C:\\\\Temp\\\\old.txt",
              size: 1234,
              deletedMs: 1700000000000,
              isDir: false,
            },
            {
              id: "C:\\\\$Recycle.Bin\\\\S-1\\\\$IBBB",
              name: "folder",
              originalPath: "C:\\\\Temp\\\\folder",
              size: 0,
              deletedMs: 1700000001000,
              isDir: true,
            },
          ],
        });
      case "recycle_restore":
      case "recycle_purge":
        return ok({ results: ((args && args.ids) || []).map((id) => ({ id })) });
      case "file_meta": {
        const p = String((args && args.path) || "").toLowerCase();
        if (p.endsWith("alpha.txt")) return ok({ width: 1920, height: 1080, durationSecs: 300 });
        if (p.endsWith("doc.pdf")) return ok({ width: 800, height: 1200, durationSecs: 0 });
        return ok({});
      }
      case "integration_status":
        return ok({ contextMenu: false, wineHotkey: false });
      case "set_context_menu":
      case "set_wine_hotkey":
        return ok({ enabled: !!(args && args.enabled) });
      case "smart_sort_plan":
        return ok({
          items: ((args && args.rules) || []).length
            ? [
                { source: "C:\\\\Test\\\\a.pdf", targetDir: "C:\\\\Test\\\\Книги", rule: "Книги" },
                { source: "C:\\\\Test\\\\b.mp4", targetDir: "C:\\\\Test\\\\Видео", rule: "Видео" },
              ]
            : [],
        });
      case "smart_sort_execute":
        return ok({ processed: 2, skipped: 0, replaced: 0, renamed: 0, cancelled: false, errors: [] });
      default:
        return ok({});
    }
  }
  window.ipc = {
    postMessage(raw) {
      const req = JSON.parse(raw);
      (window.__ipcLog = window.__ipcLog || []).push({ cmd: req.cmd, args: req.args });
      setTimeout(() => window.__rxResolve(handle(req)), 0);
    },
  };
})();
`;

const harnessParts = [];
for (const file of testFiles) {
  harnessParts.push(readFileSync(join(testsDir, file), "utf8"));
}

// Tests register with uiTest(); the scheduler runs them one at a time (they
// share one live page) and finally publishes the results for --dump-dom.
const testBootstrap = `
window.__uiResults = [];
window.__uiQueue = [];
window.__uiErrors = [];
window.addEventListener("error", (e) =>
  window.__uiErrors.push(String((e.error && e.error.stack) || e.message))
);
window.addEventListener("unhandledrejection", (e) =>
  window.__uiErrors.push("unhandledrejection: " + String((e.reason && e.reason.stack) || e.reason))
);
window.uiTest = (name, fn) => window.__uiQueue.push({ name, fn });
(async function () {
  await new Promise((r) => setTimeout(r, 0));
  for (const t of window.__uiQueue) {
    const errBase = window.__uiErrors.length;
    try {
      await t.fn();
      window.__uiResults.push({ name: t.name, ok: true });
    } catch (e) {
      const extra = window.__uiErrors.slice(errBase);
      window.__uiResults.push({
        name: t.name,
        ok: false,
        error: String((e && e.stack) || e) + (extra.length ? "\\npage errors:\\n" + extra.join("\\n") : ""),
      });
    }
  }
  const pre = document.createElement("pre");
  pre.id = "test-results";
  pre.textContent = JSON.stringify(window.__uiResults);
  document.body.appendChild(pre);
})();
`;

const harness = indexHtml
  .replace(/<link rel="stylesheet"[^>]*>/, () => `<style>${stylesCss}</style>`)
  .replace(
    /<script src="rx:\/\/localhost\/app\.js"><\/script>/,
    () =>
      `<script>${ipcStub}</script>\n` +
      `<script>${appJs}</script>\n` +
      `<script>${testBootstrap}</script>\n` +
      harnessParts.map((t) => `<script>${t}</script>`).join("\n")
  );

const workDir = mkdtempSync(join(tmpdir(), "rx-ui-tests-"));
const harnessPath = join(workDir, "harness.html");
writeFileSync(harnessPath, harness, "utf8");

const chromeArgs = [
  "--headless=new",
  "--disable-gpu",
  "--no-first-run",
  "--no-default-browser-check",
  "--disable-extensions",
  "--mute-audio",
  "--virtual-time-budget=20000",
  "--dump-dom",
  `file:///${harnessPath.replace(/\\/g, "/")}`,
];

let dom = "";
try {
  dom = execFileSync(chrome, chromeArgs, {
    encoding: "utf8",
    timeout: 120000,
    stdio: ["ignore", "pipe", "ignore"],
    maxBuffer: 64 * 1024 * 1024,
  });
} catch (err) {
  console.error("Chrome failed:", err.message);
  process.exit(2);
}

const match = dom.match(/<pre id="test-results">([\s\S]*?)<\/pre>/);
if (!match) {
  console.error("Test harness produced no results (page did not finish).");
  console.error("Harness: " + harnessPath);
  process.exit(2);
}

const unescapeHtml = (s) =>
  s
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");

let results;
try {
  results = JSON.parse(unescapeHtml(match[1]));
} catch (err) {
  console.error("Could not parse test results:", err.message);
  console.error(match[1]);
  process.exit(2);
}

let failed = 0;
for (const r of results) {
  if (r.ok) {
    console.log(`  ok   ${r.name}`);
  } else {
    failed++;
    console.log(`  FAIL ${r.name}\n       ${r.error}`);
  }
}
console.log(`\n${results.length - failed}/${results.length} UI checks passed (${testFiles.join(", ")})`);
process.exit(failed ? 1 : 0);
