export const LANGUAGE_IDS = ["rust", "node", "python"] as const;
export type LanguageId = (typeof LANGUAGE_IDS)[number];
export type CacheRule = {
  readonly id: string;
  readonly matchDir: string;
  readonly subPath?: string;
  readonly maxDepth: 4;
  readonly strategy: "cargo_target" | "atomic" | "entries";
  readonly atomicSubdirs?: readonly string[];
  readonly requireCargoSignature?: boolean;
};
export type LanguagePreset = {
  readonly id: LanguageId;
  readonly labelKey: "langRust" | "langNode" | "langPython";
  readonly hintKey: "langRustHint" | "langNodeHint" | "langPythonHint";
  readonly processes: readonly string[];
  readonly caches: readonly CacheRule[];
};
export const LANGUAGE_PRESETS: readonly LanguagePreset[] = [
  {
    id: "rust",
    labelKey: "langRust",
    hintKey: "langRustHint",
    processes: ["cargo", "rustc", "sccache", "cc1", "cc1plus", "ld", "lld"],
    caches: [
      {
        id: "cargo",
        matchDir: "target",
        maxDepth: 4,
        strategy: "cargo_target",
        requireCargoSignature: true,
      },
    ],
  },
  {
    id: "node",
    labelKey: "langNode",
    hintKey: "langNodeHint",
    processes: ["tsc", "esbuild", "webpack", "vite", "swc", "next", "turbo"],
    caches: [
      {
        id: "next",
        matchDir: ".next",
        subPath: "cache",
        maxDepth: 4,
        strategy: "entries",
        atomicSubdirs: ["webpack"],
      },
      {
        id: "turbo",
        matchDir: ".turbo",
        subPath: "cache",
        maxDepth: 4,
        strategy: "entries",
      },
      { id: "vite", matchDir: ".vite", maxDepth: 4, strategy: "atomic" },
      {
        id: "parcel",
        matchDir: ".parcel-cache",
        maxDepth: 4,
        strategy: "atomic",
      },
    ],
  },
  {
    id: "python",
    labelKey: "langPython",
    hintKey: "langPythonHint",
    processes: ["pytest", "mypy", "ruff", "pyright", "uv", "pip"],
    caches: [
      {
        id: "pytest",
        matchDir: ".pytest_cache",
        maxDepth: 4,
        strategy: "atomic",
      },
      { id: "mypy", matchDir: ".mypy_cache", maxDepth: 4, strategy: "atomic" },
      { id: "ruff", matchDir: ".ruff_cache", maxDepth: 4, strategy: "atomic" },
    ],
  },
];
