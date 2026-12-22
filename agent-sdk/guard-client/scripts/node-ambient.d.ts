// Minimal build-only ambient declarations for the Node built-ins used by index.ts and src/temporal.ts.
// Keeps `tsc -p tsconfig.json` zero-dependency and independent of @types/node.
// Not emitted to dist/ and not shipped in the npm package.
declare module "node:fs" {
  export function readFileSync(path: string, encoding: "utf8"): string;
  export function statSync(path: string): { mtimeMs: number };
}

declare module "node:crypto" {
  export interface Hash {
    update(data: string | Uint8Array): Hash;
    digest(encoding: "hex"): string;
  }
  export function createHash(algorithm: string): Hash;
  export function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean;
}

declare const process: {
  readonly env: Record<string, string | undefined>;
};
