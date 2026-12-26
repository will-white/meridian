import type { Plugin } from "esbuild";

export declare function withTopLevelConst(code: string): Promise<string>;
export declare function topLevelConst(): Plugin;
