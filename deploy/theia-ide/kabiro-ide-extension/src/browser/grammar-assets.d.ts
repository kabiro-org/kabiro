// Theia's CommonJS extension compiler does not resolve the package's .d.mts subpaths.
// Keep the grammar-data boundary typed without loading Shiki's rendering engine.
declare module "@shikijs/langs/*" {
  const grammars: readonly {
    readonly scopeName: string;
    readonly name: string;
    readonly [key: string]: unknown;
  }[];
  export default grammars;
}

declare module "@shikijs/themes/*" {
  const theme: {
    readonly name: string;
    readonly type?: "light" | "dark";
    readonly colors?: Readonly<Record<string, string>>;
    readonly semanticHighlighting?: boolean;
    readonly semanticTokenColors?: Readonly<Record<string, unknown>>;
    readonly tokenColors?: readonly {
      readonly name?: string;
      readonly scope?: string | readonly string[];
      readonly settings: Readonly<Record<string, string | undefined>>;
    }[];
  };
  export default theme;
}
