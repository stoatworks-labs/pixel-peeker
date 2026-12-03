import { readFileSync } from 'node:fs';
import { defineConfig, type Plugin } from 'vite';

const pkg = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'));
import react from '@vitejs/plugin-react';

/**
 * Replace the NovaStar export module with an empty stub in `lite` mode.
 *
 * Why this is needed on top of the `NOVASTAR_EXPORTS` flag: Rollup does eliminate the
 * guarded JSX, but it decides chunk boundaries from the module graph *before* that
 * elimination, so it still emitted a `novastar-*.js` chunk that nothing imported. An
 * orphaned 4 kB chunk is never fetched, but shipping dead code in a build whose whole
 * purpose is "this variant does not do NovaStar" is the wrong signal.
 *
 * Resolving the specifier to a stub means the real module never enters the graph at all.
 */
function stripNovaStarExports(): Plugin {
  const STUB = '\0pixel-peeker:absent-export';
  const VMP_STUB = '\0pixel-peeker:absent-vmp-import';
  return {
    name: 'pixel-peeker:strip-novastar-exports',
    enforce: 'pre',
    resolveId(source) {
      if (/(^|\/)export\/novastar(\.ts)?$/.test(source)) return STUB;
      if (/(^|\/)import\/vmp(\.ts)?$/.test(source)) return VMP_STUB;
      return null;
    },
    load(id) {
      // Never reached at runtime: every call site sits behind a false constant and is
      // eliminated. These exist only so the import still resolves.
      const dead = '() => { throw new Error("NovaStar exports are not in this build"); }';
      if (id === VMP_STUB) {
        return [`export const importNprj = ${dead};`, `export const describeImport = ${dead};`].join('\n');
      }
      if (id !== STUB) return null;
      return [
        `export const buildCabinetScheduleCsv = ${dead};`,
        `export const buildLctBrief = ${dead};`,
        `export const buildInterchange = ${dead};`,
      ].join('\n');
    },
  };
}

/**
 * Stamp the version this build produced onto the support-footer script tag.
 *
 * The tag itself stays in index.html — it is the same document in dev — but the
 * version cannot be written in beside it: a literal goes stale the moment a
 * release is tagged, and a feedback report naming the wrong build is worse than
 * one naming no build at all. Same string as __APP_VERSION__ below, which is
 * what the About dialog shows.
 */
function supportFooterVersion(): Plugin {
  // Not anchored to a leading slash: this runs after Vite has rewritten public
  // asset paths, and an app built with a relative `base` has ./support-footer.js
  // by the time we see it.
  const tag = /<script\s[^>]*\bsrc="[^"]*support-footer\.js"/
  return {
    name: 'stoatworks-support-footer-version',
    transformIndexHtml: {
      order: 'post',
      handler(html: string) {
        // Loud on purpose. The tag is hand-written markup, so a rename or a
        // tidy-up could silently detach the version from every report filed
        // afterwards, and nothing downstream would look wrong.
        if (!tag.test(html)) {
          throw new Error('no support-footer.js tag in index.html — nothing to stamp')
        }
        return html.replace(tag, (m) => `${m} data-version="v${pkg.version}"`)
      }
    }
  }
}

export default defineConfig(({ mode }) => ({
  // The About dialog shows the version the build actually produced. about-data.js
  // carries one baked at sync time as a fallback, and it goes stale the moment a
  // release is tagged; this is the one that is always right.
  define: { __APP_VERSION__: JSON.stringify(`v${pkg.version}`) },
  plugins: [react(), supportFooterVersion(), ...(mode === 'lite' ? [stripNovaStarExports()] : [])],
}));
