// Precompile the existing MCP schemas. Workers do not allow runtime eval.
import { execFileSync } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';
import standalone from 'ajv/dist/standalone/index.js';
import { tool as taskTool, chatTool, statusTool } from '../src/task-tool.js';

const python = process.env.VIPA_PYTHON || (process.env.VIPA_HOME || homedir() + '/.vipa') + '/env/bin/python';
const tools = JSON.parse(execFileSync(python, ['-B', '../server/tool_schema.py'], { encoding: 'utf8' }));
tools.tools.push(taskTool, chatTool, statusTool);
tools.tools.find((t) => t.name === 'vipa_routine').description +=
  ' For Google Tasks changes in ordinary chat use vipa_chat_task without a browser.';
const ajv = new Ajv({ strict: false, code: { source: true }, ownProperties: true });
addFormats(ajv);
const names = {};
for (const tool of tools.tools) {
  tool.description = tool.description
    .replaceAll('Mac review', 'VIPA review')
    .replaceAll('local review', 'VIPA review');
  ajv.addSchema(tool.inputSchema, tool.name);
  names[tool.name] = tool.name;
}
mkdirSync('generated', { recursive: true });
writeFileSync('generated/tools.json', JSON.stringify(tools));
writeFileSync('generated/validate.cjs', standalone(ajv, names));
execFileSync(python, ['-B', 'scripts/generate_font.py']);
