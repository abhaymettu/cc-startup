import fs from 'node:fs';

if (process.env.CC_STARTUP_PLUGIN_RECORD) {
  fs.writeFileSync(process.env.CC_STARTUP_PLUGIN_RECORD, `${JSON.stringify({
    cwd: process.cwd(),
    pluginRoot: process.env.CLAUDE_PLUGIN_ROOT || null,
    projectDir: process.env.CLAUDE_PROJECT_DIR || null,
  })}\n`, 'utf8');
}

process.stdout.write('plugin hook context\n');
