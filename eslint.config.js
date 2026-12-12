const { defineConfig } = require('eslint/config');
const js = require('@eslint/js');
const nx = require('@nx/eslint-plugin');
const jsonc = require('eslint-plugin-jsonc');

const jsonRules = {
    indent: [
        'error',
        4,
        {
            SwitchCase: 1,
            ignoredNodes: ['VariableDeclaration[declarations.length=0]']
        }
    ]
};

const javascriptRules = {
    ...jsonRules,
    '@nx/enforce-module-boundaries': [
        'error',
        {
            enforceBuildableLibDependency: true,
            allow: [],
            depConstraints: [
                {
                    sourceTag: '*',
                    onlyDependOnLibsWithTags: ['*']
                }
            ]
        }
    ],
    'no-inner-declarations': 'error',
    'quotes': ['error', 'single'],
    'quote-props': ['error', 'consistent-as-needed'],
    'comma-dangle': ['error', 'never'],
    'no-trailing-spaces': 'error',
    'no-extra-semi': 'error',
    'no-unused-vars': ['error', {
        args: 'after-used',
        argsIgnorePattern: '^__unused',
        caughtErrorsIgnorePattern: '^__unused',
        destructuredArrayIgnorePattern: '^__unused',
        varsIgnorePattern: '^__unused',
        ignoreRestSiblings: true
    }],
    'semi': ['error', 'always']
};

const typescriptRules = {
    'no-unused-vars': 'off',
    '@typescript-eslint/no-explicit-any': 'error',
    '@typescript-eslint/no-non-null-assertion': 'error',
    '@typescript-eslint/no-unused-vars': javascriptRules['no-unused-vars'],
    '@typescript-eslint/no-floating-promises': 'error',
    '@typescript-eslint/promise-function-async': 'error',
    '@typescript-eslint/no-misused-promises': 'error'
};

module.exports = defineConfig([
    {
        ignores: [
            '**/dist/**', '**/build/**', '**/coverage/**', '**/.nx/**',
            '**/config.json', '**/config.test.json', '**/config.{_test,test}.js',
            '**/*.cjs', '.devcontainer/**', 'packages/itmat-docker/**',
            'test/fixtures/**', '**/msrCrypto.js'
        ]
    },
    ...nx.configs['flat/base'],
    {
        files: ['packages/itmat-ui-react/**/*.{ts,tsx,js,jsx}'],
        extends: [nx.configs['flat/react']],
        rules: {
            'react/style-prop-object': 'off',
            // Surface new React Compiler diagnostics without blocking existing components.
            'react-hooks/purity': 'warn',
            'react-hooks/set-state-in-effect': 'warn'
        }
    },
    ...nx.configs['flat/typescript'],
    ...nx.configs['flat/javascript'],
    {
        // Nx's TypeScript preset also disables core checks such as no-undef in JS.
        files: ['**/*.{js,jsx,mjs}'],
        extends: [js.configs.recommended]
    },
    {
        files: ['**/*.{js,jsx,mjs,ts,tsx,mts,cts}'],
        languageOptions: {
            ecmaVersion: 2022,
            parserOptions: {
                tsconfigRootDir: __dirname,
                projectService: true,
                warnOnUnsupportedTypeScriptVersion: false
            }
        },
        rules: javascriptRules
    },
    {
        files: ['**/*.{ts,tsx,mts,cts}'],
        rules: typescriptRules
    },
    {
        files: ['**/*.{test,spec}.{ts,tsx}'],
        rules: { '@typescript-eslint/no-explicit-any': 'warn' }
    },
    {
        files: ['**/*.json'],
        extends: [jsonc.configs['flat/recommended-with-json']],
        rules: jsonRules
    }
]);
