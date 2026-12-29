import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { isSupportedNode, MIN_NODE_VERSION, missingSqliteHint } from '../src/config/node-version.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8');

describe('required Node.js version', () => {
  it('is the same in the package, the lockfile and the docs', () => {
    const range = `>=${MIN_NODE_VERSION}`;
    expect(JSON.parse(read('package.json')).engines.node).toBe(range);
    expect(JSON.parse(read('package-lock.json')).packages[''].engines.node).toBe(range);
    expect(read('README.md')).toContain(`badge/node-%3E%3D${MIN_NODE_VERSION}-`);
    for (const doc of ['README.md', 'CONTRIBUTING.md']) {
      expect(read(doc), doc).toContain(`Requires **Node.js \`>= ${MIN_NODE_VERSION}\`**`);
    }
  });

  it('starts at the first release with node:sqlite and without a flag', () => {
    expect(['18.20.8', '20.20.0', '22.5.1', '22.12.0'].filter((v) => isSupportedNode(v))).toEqual([]);
    expect(['22.13.0', '22.24.0', '24.0.0'].filter((v) => !isSupportedNode(v))).toEqual([]);
  });

  it('names the needed and the running version only when node:sqlite is missing', () => {
    expect(missingSqliteHint(false)).toContain(MIN_NODE_VERSION);
    expect(missingSqliteHint(false)).toContain(process.version);
    expect(missingSqliteHint()).toBe('');
  });
});
