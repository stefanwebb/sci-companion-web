// Late-bound hooks into the compiler / decompiler so editors don't import them directly
// (they're large; they load on first use). Filled in by register-editors.js.

export const buildHooks = {
  /** @type {null | ((workspace: object, path: string, editor?: object) => Promise<boolean>)} */
  compile: null,
  /** @type {null | ((workspace: object) => Promise<boolean>)} */
  compileAll: null,
  /** @type {null | ((workspace: object, scriptNumber: number) => Promise<void>)} */
  decompile: null,
};
