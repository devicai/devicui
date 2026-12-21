import resolve from '@rollup/plugin-node-resolve';
import commonjs from '@rollup/plugin-commonjs';
import typescript from '@rollup/plugin-typescript';
import postcss from 'rollup-plugin-postcss';

const external = [
  'react',
  'react-dom',
  'react/jsx-runtime',
  'markdown-to-jsx',
  'blobatar',
  'blobatar/uri',
];

// `dist/cjs` sits inside a `"type": "module"` package, so without this Node
// reads its `.js` files as ESM and `require('@devicai/ui/core')` fails.
const commonjsPackageType = {
  name: 'commonjs-package-type',
  generateBundle() {
    this.emitFile({
      type: 'asset',
      fileName: 'package.json',
      source: '{\n  "type": "commonjs"\n}\n',
    });
  },
};

export default [
  // ESM build with types
  {
    input: { index: 'src/index.ts', core: 'src/core.ts' },
    output: {
      dir: 'dist/esm',
      format: 'esm',
      sourcemap: true,
      preserveModules: true,
      preserveModulesRoot: 'src',
    },
    plugins: [
      resolve(),
      commonjs(),
      typescript({
        tsconfig: './tsconfig.json',
        declaration: true,
        declarationDir: 'dist/esm',
      }),
      postcss({
        extract: 'styles.css',
        minimize: true,
      }),
    ],
    external,
  },
  // CJS build
  {
    input: { index: 'src/index.ts', core: 'src/core.ts' },
    output: {
      dir: 'dist/cjs',
      format: 'cjs',
      sourcemap: true,
      preserveModules: true,
      preserveModulesRoot: 'src',
      exports: 'named',
    },
    plugins: [
      resolve(),
      commonjs(),
      typescript({
        tsconfig: './tsconfig.json',
        declaration: false,
        declarationDir: undefined,
        outDir: 'dist/cjs',
      }),
      postcss({
        extract: 'styles.css',
        minimize: true,
      }),
      commonjsPackageType,
    ],
    external,
  },
];
