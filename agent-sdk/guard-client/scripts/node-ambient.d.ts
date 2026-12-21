// Minimal build-only ambient declarations for the two Node built-ins used by index.ts.
// Keeps `tsc -p tsconfig.json` zero-dependency and independent of @types/node.
// Not emitted to dist/ and not shipped in the npm package.
declare module "node:fs" {
  export function readFileSync(path: string, encoding: "utf8"): string;
  export function statSync(path: string): { mtimeMs: number };
}

declare const process: {
  readonly env: Record<string, string | undefined>;
};
