#!/usr/bin/env node
// Turns legal/*.md into landing/<name>/index.html. The Markdown is the source:
// change it there and run `node legal/build.mjs`.
import fs from 'node:fs';

const root = new URL('../', import.meta.url);
const { marked } = await import(new URL('sync/node_modules/marked/lib/marked.esm.js', root));
const read = (path) => fs.readFileSync(new URL(path, root), 'utf8');

const template = read('landing/agents/index.html');
const between = (from, to) => template.slice(template.indexOf(from), template.indexOf(to) + to.length);

const PAGES = {
  terms: 'The terms for stꝋf and stꝋf Sync.',
  privacy: 'What stꝋf keeps about you, why, and what you can do about it.',
};

for (const [name, description] of Object.entries(PAGES)) {
  const markdown = read(`legal/${name}.md`);
  // An unfinished text must not be published by accident.
  const open = markdown.match(/\*\*\[[^\]]*\]\*\*|DRAFT/g);
  if (open && !process.argv.includes('--draft')) {
    console.error(`${name}: ${open.length} open question(s): ${open.join(' | ')}`);
    process.exitCode = 1;
    continue;
  }
  const body = marked(markdown.replace(/^(# )stuf: /m, '$1stꝋf: ')).replaceAll('<table>', '<div class="table"><table>').replaceAll('</table>', '</table></div>');
  fs.mkdirSync(new URL(`landing/${name}/`, root), { recursive: true });
  fs.writeFileSync(new URL(`landing/${name}/index.html`, root), `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <meta name="theme-color" content="#1c1c1e" />
    <meta name="description" content="${description}" />
    <link rel="icon" type="image/svg+xml" href="/icon.svg" />
    <title>${name === 'terms' ? 'Terms' : 'Privacy'} — stꝋf</title>
    <link rel="stylesheet" href="/src/style.css" />
  </head>
  <body>
    ${between('<nav', '</nav>')}

    <main class="guide">
${body}
    </main>

    ${between('<footer', '</footer>')}
  </body>
</html>
`);
  console.log(`landing/${name}/index.html`);
}
