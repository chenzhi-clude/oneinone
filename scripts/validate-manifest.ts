import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, extname } from 'node:path';

const ROOT = process.cwd();

const ALLOWED_TOP_KEYS = new Set([
  '$schema',
  'manifestVersion',
  'id',
  'publisher',
  'name',
  'version',
  'description',
  'repository',
  'license',
  'icon',
  'cover',
  'screenshots',
  'engines',
  'execution',
  'pluginApi',
  'main',
  'contributes',
  'capabilities'
]);

const ALLOWED_CAPABILITIES = new Set([
  'workspace:read',
  'workspace:write',
  'workspace:create',
  'agent:read',
  'agent:launch',
  'terminal:send',
  'terminal:read',
  'notifications:show',
  'storage:own',
  'secrets:own',
  'settings:own',
  'appearance:write',
  'automation:read',
  'automation:write',
  'history:read'
]);

const ALLOWED_EVENTS = new Set([
  'workspace.created',
  'workspace.removed',
  'agent.status.changed',
  'workspace.changed',
  'editor.typography.changed'
]);

const ALLOWED_HOOKS = new Set([
  'terminal.send',
  'workspace.create.before',
  'workspace.create.after',
  'agent.launch.before',
  'agent.prompt.before',
  'agent.tool.before',
  'agent.tool.after',
  'editor.save.before'
]);

const ALLOWED_ICONS = new Set([
  'activity', 'bar-chart-3', 'bell', 'blocks', 'book', 'bot', 'bug', 'calendar', 'cloud', 'code',
  'database', 'file-text', 'flag', 'folder', 'gauge', 'globe', 'hammer', 'layers', 'lightbulb',
  'package', 'plug', 'puzzle', 'rocket', 'star', 'terminal', 'wrench', 'zap', 'add', 'remove',
  'delete', 'edit', 'refresh', 'search', 'settings', 'check', 'close', 'info', 'warning', 'error',
  'open-external', 'copy', 'download', 'upload', 'play', 'pause', 'stop', 'more', 'expand',
  'collapse', 'next', 'filter', 'branch', 'file', 'agent', 'link'
]);

const FORBIDDEN_BINARY_EXTS = new Set(['.exe', '.dll', '.so', '.dylib', '.node', '.zip', '.tar', '.gz', '.ttf', '.otf', '.bin']);

function assert(cond: unknown, msg: string): asserts cond {
  if (!cond) {
    throw new Error(`Manifest validation failed: ${msg}`);
  }
}

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === '.git' || name === 'node_modules') continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walkFiles(full, out);
    else out.push(full);
  }
  return out;
}

const manifestPath = join(ROOT, 'orca-plugin.json');
assert(existsSync(manifestPath), 'orca-plugin.json missing');
const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;

for (const key of Object.keys(manifest)) {
  assert(ALLOWED_TOP_KEYS.has(key), `unknown top-level key "${key}"`);
}

assert(manifest.manifestVersion === 2, 'manifestVersion must be 2');
assert(typeof manifest.id === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(manifest.id), 'invalid plugin id');
assert(!String(manifest.id).startsWith('orca-'), 'plugin id must not use reserved orca- prefix');
if (manifest.publisher !== undefined) {
  assert(typeof manifest.publisher === 'string' && manifest.publisher.length > 0, 'publisher must be a non-empty string when provided');
}
assert(typeof manifest.license === 'string' && existsSync(join(ROOT, 'LICENSE')), 'license & LICENSE file required');
assert(manifest.execution === 'trusted-worker', 'execution must be trusted-worker');
assert(manifest.pluginApi === 1, 'pluginApi must be 1');

const engines = manifest.engines as Record<string, unknown> | undefined;
assert(engines && typeof engines.orca === 'string', 'engines.orca required');

assert(typeof manifest.main === 'string' && existsSync(join(ROOT, manifest.main)), `main file missing: ${String(manifest.main)}`);

const caps = manifest.capabilities as Array<{ kind: string }> | undefined;
assert(Array.isArray(caps), 'capabilities must be an array');
for (const c of caps) {
  assert(ALLOWED_CAPABILITIES.has(c.kind), `unknown capability "${c.kind}"`);
}

const contributes = (manifest.contributes ?? {}) as Record<string, unknown>;
const panels = (contributes.panels ?? []) as Array<{ id: string; entry: string; icon?: string; ui?: string }>;
assert(panels.length > 0, 'at least one panel required');
for (const p of panels) {
  assert(existsSync(join(ROOT, p.entry)), `panel entry missing: ${p.entry}`);
  if (typeof p.icon === 'string') {
    assert(ALLOWED_ICONS.has(p.icon), `unknown panel icon "${p.icon}"`);
  }
}

const statusItems = (contributes.statusBarItems ?? []) as Array<{ id: string; icon?: string; command?: string }>;
const commands = new Set(((contributes.commands ?? []) as Array<{ id: string }>).map(c => c.id));
for (const s of statusItems) {
  if (s.icon) assert(ALLOWED_ICONS.has(s.icon), `unknown statusBar icon "${s.icon}"`);
  if (s.command) assert(commands.has(s.command), `statusBar command not declared: ${s.command}`);
}

for (const ev of (contributes.events ?? []) as Array<{ on: string }>) {
  assert(ALLOWED_EVENTS.has(ev.on), `unknown event "${ev.on}"`);
}

for (const hk of (contributes.hooks ?? []) as Array<{ event: string }>) {
  assert(ALLOWED_HOOKS.has(hk.event), `unknown hook "${hk.event}"`);
}

// Check panel isolation: no external http(s) src/href references
const panelHtmlPath = join(ROOT, 'panel/index.html');
const panelHtml = readFileSync(panelHtmlPath, 'utf8');
const extUrls = [...panelHtml.matchAll(/\b(?:src|href)\s*=\s*["']https?:\/\/[^"']+["']/gi)];
assert(extUrls.length === 0, `panel/index.html contains external URL(s): ${extUrls.map(m => m[0]).join(', ')}`);

// Check no forbidden binaries
for (const file of walkFiles(ROOT)) {
  const ext = extname(file).toLowerCase();
  assert(!FORBIDDEN_BINARY_EXTS.has(ext), `forbidden binary file in plugin repo: ${file}`);
}

// Check no .svg top-level icon in manifest
if (typeof manifest.icon === 'string') {
  assert(!manifest.icon.endsWith('.svg'), 'top-level plugin icon must not be .svg');
}

const qualifiedId = typeof manifest.publisher === 'string' ? `${manifest.publisher}.${manifest.id}` : String(manifest.id);
const settingsCount = Array.isArray(contributes.settings) ? contributes.settings.length : 0;
console.log(
  `MANIFEST_VALID (id=${qualifiedId}, v${manifest.version}, capabilities=${caps.length}, panels=${panels.length}, settings=${settingsCount})`
);
