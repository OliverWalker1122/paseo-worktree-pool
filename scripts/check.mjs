import { readFile, readdir } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { posix as path } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const root = fileURLToPath(new URL("../", import.meta.url));
const violations = [];
const seen = new Set();
function report(file, reason) {
  violations.push(file + " — " + reason);
}
const overviews = ["OVERVIEW.md", "OVERVIEW.zh-CN.md"];
const screenshots = [
  "assets/worktree-pool-en.png",
  "assets/worktree-pool-zh-CN.png",
];
const links = [];
const pngSignature = Buffer.from("89504e470d0a1a0a", "hex");

async function auditListing() {
  const manifest = JSON.parse(
    await readFile(path.join(root, "paseo-plugin.json"), "utf8"),
  );
  const pkg = JSON.parse(
    await readFile(path.join(root, "package.json"), "utf8"),
  );
  if (
    manifest.id !== pkg.name ||
    !manifest.requirements?.paseo ||
    manifest.description !== pkg.description
  )
    report(
      "paseo-plugin.json",
      "check package identity, description and version requirement",
    );
  for (const required of [
    "paseo-plugin.json",
    "OVERVIEW.md",
    "OVERVIEW.*.md",
    "assets/",
  ])
    if (!pkg.files?.includes(required))
      report("package.json", "missing package entry " + required);
  for (const [locale, entry, image, language] of [
    ["en", manifest, screenshots[0], /[a-z]/i],
    [
      "zh-CN",
      manifest.translations?.["zh-CN"],
      screenshots[1],
      /\p{Script=Han}/u,
    ],
  ]) {
    const text = entry?.description;
    if (
      !entry?.name?.trim() ||
      typeof text !== "string" ||
      !language.test(text) ||
      /[\r\n—]|[.!?]\s+\S|[。！？]\s*\S/.test(text)
    )
      report(
        "paseo-plugin.json",
        "expected a localized name and single sentence for " + locale,
      );
    if (
      !Array.isArray(entry?.media) ||
      entry.media[0] !== image ||
      !seen.has(image)
    )
      report("paseo-plugin.json", "missing localized screenshot " + image);
  }
}
const dom =
  /\b(?:document|window|navigator|localStorage|sessionStorage|HTMLElement|DOMParser)\b|\b(?:className|onClick|dangerouslySetInnerHTML)\s*[:=]|<\/?(?:div|span|p|a|button|input|textarea|select|option|form|label|img|svg|path|canvas|video|audio|ul|ol|li|h[1-6]|table|thead|tbody|tr|td|th|section|article|header|footer|main|nav|aside|pre|code|strong|em|br|hr)(?=[\s/>])|<\/[a-z]+>|<reference\s+lib=["']dom/;
const allowedRuntimeSpecifiers = Object.freeze({
  client: new Set([
    "@getpaseo/plugin",
    "@getpaseo/plugin/client",
    "@getpaseo/plugin/client/ui",
    "@tanstack/react-query",
    "react",
    "react-native",
    "zod",
  ]),
  shared: new Set(["@getpaseo/plugin", "zod"]),
  server: new Set([
    "@getpaseo/plugin",
    "@getpaseo/plugin/server",
    "@getpaseo/plugin/server/acp",
    "@getpaseo/plugin/server/provider",
    "@getpaseo/plugin/server/usage",
    "zod",
  ]),
});
function auditRuntime(file, source) {
  const side = /^(?:index\.)?(client|server|shared)[/.]/.exec(file)?.[1];
  if (!side || !/\.[cm]?[jt]sx?$/.test(file)) return;
  if (side === "client" && dom.test(source))
    report(file, "DOM or HTML in native client");
  for (const { fileName: spec } of ts.preProcessFile(source, true, true)
    .importedFiles) {
    if (spec.startsWith(".")) {
      const target = path.join(path.dirname(file), spec).split("/")[0];
      if (target !== side && target !== "shared")
        report(file, "cross-runtime relative import");
      continue;
    }
    if (
      side !== "server" &&
      (isBuiltin(spec) ||
        spec.startsWith("node:") ||
        /^@getpaseo\/plugin\/server\b/.test(spec))
    ) {
      report(file, "server dependency in " + side);
      continue;
    }
    if (
      side !== "client" &&
      /^(?:react(?:-native|-dom)?|@getpaseo\/plugin\/client|@tanstack\/react-query)(?:\/|$)/.test(
        spec,
      )
    ) {
      report(file, "client dependency in " + side);
      continue;
    }
    if (spec.startsWith("/") || spec === "@getpaseo/plugin/client/host") {
      report(file, "unsupported import");
      continue;
    }
    if (side === "server" && (isBuiltin(spec) || spec.startsWith("node:")))
      continue;
    if (!allowedRuntimeSpecifiers[side]?.has(spec))
      report(
        file,
        `disallowed or dev-only dependency "${spec}" in ${side} (must resolve without node_modules on Paseo 0.23+)`,
      );
  }
}
async function scan(dir = "") {
  for (const entry of await readdir(path.join(root, dir), {
    withFileTypes: true,
  })) {
    if (
      ["node_modules", ".git", ".worktrees"].includes(entry.name) ||
      /^[.]env/.test(entry.name)
    )
      continue;
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await scan(file);
      continue;
    }
    if (!entry.isFile()) {
      report(file, "unsupported file type");
      continue;
    }
    seen.add(file);
    const data = await readFile(path.join(root, file));
    if (screenshots.includes(file)) {
      if (
        !data.subarray(0, 8).equals(pngSignature) ||
        data.toString("ascii", 12, 16) !== "IHDR"
      )
        report(file, "invalid PNG header");
      continue;
    }
    const source = data.toString("utf8");
    if (file.endsWith(".md")) {
      for (const [, target] of source.matchAll(
        /\]\((\.\.?\/[^)#]+)(?:#[^)]*)?\)/g,
      ))
        links.push([file, path.join(path.dirname(file), target)]);
    }
    if (/file:\/\//i.test(source)) report(file, "local file URL");
    if (
      /paseo[-_]team|worktree_pool[_]handoff|handoffUsePaseo[T]eam/i.test(
        file + source,
      )
    )
      report(file, "cross-plugin reference or retired API");
    if (/\u69fd/u.test(file + source)) report(file, "forbidden terminology");
    // Public documentation explains which procfs entry the detector excludes.
    const publicDocs = /^(?:README|OVERVIEW)(?:\.zh-CN)?\.md$/.test(file);
    const content =
      file === ".gitignore" ? source.replace(/^[.]env\*$/m, "") : source;
    if (
      /(?<!\bprocess)[.]env/i.test(content) ||
      (!publicDocs && /\benviron\b/.test(content))
    )
      report(file, "private data path");
    if (
      /^OVERVIEW.*\.md$/.test(file) &&
      /\b(?:paseo\s+plugin\s+add|npm\s+(?:install|i))\b/i.test(source)
    )
      report(file, "installation command in overview");
    if (file === "tsconfig.json" && /"dom"/i.test(source))
      report(file, "DOM library");
    auditRuntime(file, source);
  }
}
await scan();
await auditListing();
for (const [file, target] of links)
  if (!seen.has(target)) report(file, "missing link target " + target);
for (const file of overviews)
  if (!seen.has(file)) report(file, "missing overview");
if (violations.length) {
  console.error(violations.join("\n"));
  process.exitCode = 1;
} else console.log("Static audit passed (" + seen.size + " files)");
