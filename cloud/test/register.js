import { registerHooks } from 'node:module';
import { readFileSync } from 'node:fs';
registerHooks({
  load(url, context, next) {
    if (url.endsWith('.wasm'))
      return {
        shortCircuit: true,
        format: 'module',
        source:
          'import {readFileSync} from "node:fs"; export default new WebAssembly.Module(readFileSync(new URL(import.meta.url)))',
      };
    if (/\.(md|sql|txt)$/.test(url))
      return {
        shortCircuit: true,
        format: 'module',
        source: 'export default ' + JSON.stringify(readFileSync(new URL(url), 'utf8')),
      };
    return next(url, context);
  },
});
