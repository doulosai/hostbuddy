import { register } from "node:module";

// App modules import each other without file extensions. Node's type stripper
// only loads those files when resolution appends ".ts".
register(new URL("./resolve-ts-imports.mjs", import.meta.url), {
  parentURL: import.meta.url,
});
