/**
 * Ambient types for Apollo Server's plugin subpath export.
 *
 * `moduleResolution: "node"` (node10) predates package.json `exports` maps and
 * cannot resolve `@apollo/server/plugin/cacheControl`, even though Node resolves
 * it fine at runtime (the subpath is listed in @apollo/server's exports). The
 * signatures below mirror node_modules/@apollo/server/dist/esm/plugin/cacheControl/index.d.ts.
 * Drop this file when tsconfig moves to moduleResolution node16/nodenext/bundler.
 */
declare module '@apollo/server/plugin/cacheControl' {
  import type { ApolloServerPlugin } from '@apollo/server';

  export interface ApolloServerPluginCacheControlOptions {
    defaultMaxAge?: number;
    calculateHttpHeaders?: boolean | 'if-cacheable';
    validateDirectiveDefinition?: boolean;
    __testing__cacheHints?: Map<string, unknown>;
  }

  export function ApolloServerPluginCacheControl(
    options?: ApolloServerPluginCacheControlOptions,
  ): ApolloServerPlugin;
}
