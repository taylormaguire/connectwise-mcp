import { isBuiltin } from 'node:module';

/** The first release with node:sqlite and without a flag for it. package.json, README and CONTRIBUTING state it too. */
export const MIN_NODE_VERSION = '22.13.0';

export function isSupportedNode(version: string = process.versions.node): boolean {
  const [major = 0, minor = 0] = version.split('.').map(Number);
  return major > 22 || (major === 22 && minor >= 13);
}

/** What to add to a startup error on a Node.js without node:sqlite; empty where the module is available. */
export function missingSqliteHint(available: boolean = isBuiltin('node:sqlite')): string {
  return available
    ? ''
    : `Node.js ${MIN_NODE_VERSION} or newer is needed for node:sqlite; this is ${process.version}.`;
}
