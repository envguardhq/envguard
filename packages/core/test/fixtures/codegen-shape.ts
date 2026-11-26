// Shape of a generated env.ts, for typing the dynamic import in codegen.test.ts.
export type Env = Record<string, string | number | boolean | undefined>;
export declare class EnvError extends Error {
  readonly issues: { key: string; message: string }[];
}
export declare function loadEnv(source?: Record<string, string | undefined>, options?: { env?: string }): Env;
export declare function checkValue(spec: object, value: string): string | null;
