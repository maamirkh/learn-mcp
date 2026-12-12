// Initializes zod before any other module in the bundle runs. See the note at
// the top of src/index.ts for why this file exists and must be imported first.
// zod is marked side-effect free, so a bare `import "zod"` would be dropped
// by the bundler; reading a value from it keeps the import.
import { lazy } from "zod";

export const zodReady: boolean = typeof lazy === "function";
