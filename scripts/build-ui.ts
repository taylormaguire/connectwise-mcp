#!/usr/bin/env tsx
/**
 * Bundles ui/dashboard.ts + ui/styles.css + @modelcontextprotocol/ext-apps
 * into a single self-contained CSP-safe HTML file for MCP Apps (`ui://connectwise/dashboard.html`).
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

async function main(): Promise<void> {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const root = path.resolve(__dirname, '..');
  const entryTs = path.join(root, 'ui/dashboard.ts');
  const cssPath = path.join(root, 'ui/styles.css');
  const outHtml = path.join(root, 'src/generated/dashboard.html');

  const stripZodLocalesPlugin: esbuild.Plugin = {
    name: 'strip-unused-zod-locales',
    setup(build) {
      build.onResolve({ filter: /locales\/index\.js$/ }, (args) => {
        if (args.importer.includes('zod')) {
          return { path: 'zod-en-only-locales', namespace: 'cw-virtual' };
        }
        return undefined;
      });
      build.onLoad({ filter: /^zod-en-only-locales$/, namespace: 'cw-virtual' }, () => ({
        contents: `export { default as en } from ${JSON.stringify(
          path.join(root, 'node_modules/zod/v4/locales/en.js')
        )};`,
        loader: 'js',
        resolveDir: root,
      }));
    },
  };

  const bundled = await esbuild.build({
    entryPoints: [entryTs],
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    target: ['es2022'],
    minify: true,
    sourcemap: false,
    plugins: [stripZodLocalesPlugin],
  });

  const jsCode = bundled.outputFiles?.[0]?.text ?? '';
  const rawCss = fs.readFileSync(cssPath, 'utf8');
  const minifiedCss = (await esbuild.transform(rawCss, { loader: 'css', minify: true })).code;

  // Escape closing script tags and HTML comment openers inside inline script data
  const safeJs = jsCode.replace(/<\/script/gi, '<\\/script').replace(/<!--/g, '<\\!--');

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'; object-src 'none';" />
<title>ConnectWise PSA Dashboard</title>
<style>${minifiedCss}</style>
</head>
<body>
<div id="app"></div>
<script>${safeJs}</script>
</body>
</html>
`;

  fs.mkdirSync(path.dirname(outHtml), { recursive: true });
  fs.writeFileSync(outHtml, html, 'utf8');

  const kb = (Buffer.byteLength(html, 'utf8') / 1024).toFixed(1);
  console.log(`Built single-file MCP App UI -> ${outHtml} (${kb} KB)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
