// Builds preview.html: the real UI in one self-contained file, running against
// an in-browser mock of the API (scripts/mock-api.js). Not needed in production.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const icon = 'data:image/svg+xml;base64,' + Buffer.from(read('public/icon.svg')).toString('base64');

// The front end is native ES modules. For one self-contained file, strip the
// import lines and export keywords and run them in dependency order in one
// scope (top-level names are unique across the modules, so this works).
function bundle(files) {
  const code = files.map((f) => `// ---- ${f} ----\n` + read(f)
    .replace(/^import [^;]+;\n/gm, '')
    .replace(/^export /gm, '')).join('\n');
  const out = `(() => {\n'use strict';\n${code}\n})();`;
  new Function(out); // fails here if two modules define the same top-level name
  return out;
}

const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Familia (preview)</title>
<link rel="icon" href="${icon}">
<style>
${read('public/styles.css')}
</style>
</head>
<body>
<div id="app"></div>
<script src="https://cdn.jsdelivr.net/npm/sortablejs@1.15.7/Sortable.min.js"></script>
<script>
window.SN_SEED = ${JSON.stringify(JSON.parse(read('scripts/seed-data.json')))};
${read('scripts/mock-api.js')}
</script>
<script>
${bundle(['public/ui.js', 'public/core.js', 'public/notes.js', 'public/calendar.js', 'public/app.js'])}
</script>
</body>
</html>
`;

fs.writeFileSync(path.join(root, 'preview.html'), html);
console.log('Wrote preview.html');
