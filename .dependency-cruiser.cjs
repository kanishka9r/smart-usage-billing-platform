/** @type {import('dependency-cruiser').IConfiguration} */
module.exports = {
  forbidden: [
    {
      name: 'no-cross-module-deep-import',
      severity: 'error',
      comment:
        'A module may import another module ONLY through that module index.ts entrypoint. Everything may import from platform.',
      from: {
        path: '^src/([^/]+)/',
      },
      to: {
        path: '^src/(?!platform/)([^/]+)/(?!index\\.(?:ts|js)$).+',
        pathNot: '^src/$1/',
      },
    },
    {
      name: 'platform-cannot-import-domain-modules',
      severity: 'error',
      comment:
        'platform is the shared kernel; domain modules may depend on platform, never the reverse.',
      from: {
        path: '^src/platform/',
      },
      to: {
        path: '^src/(?!platform/)[^/]+/',
      },
    },
    {
      name: 'server-imports-module-index-only',
      severity: 'error',
      comment:
        'The composition root (src/server.ts) may import modules only through their index.ts entrypoints.',
      from: {
        path: '^src/server\\.ts$',
      },
      to: {
        path: '^src/[^/]+/(?!index\\.(?:ts|js)$).+',
      },
    },
    {
      name: 'no-circular',
      severity: 'error',
      comment: 'Circular dependencies blur module ownership boundaries.',
      from: {},
      to: {
        circular: true,
      },
    },
  ],
  options: {
    doNotFollow: {
      path: 'node_modules',
    },
    tsPreCompilationDeps: true,
    tsConfig: {
      fileName: 'tsconfig.json',
    },
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'require', 'node', 'default'],
      extensions: ['.ts', '.js', '.json'],
    },
  },
};
