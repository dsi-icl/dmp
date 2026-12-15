const { defineConfig } = require('eslint/config');
const { fixupPluginRules } = require('@eslint/compat');
const js = require('@eslint/js');
const nx = require('@nx/eslint-plugin');
const jsonc = require('eslint-plugin-jsonc');
const jsxA11y = require('eslint-plugin-jsx-a11y');
const react = require('eslint-plugin-react');
const reactHooks = require('eslint-plugin-react-hooks');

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
    // Report newly recommended ESLint 10 rules while existing code is migrated.
    'no-unassigned-vars': 'warn',
    'no-useless-assignment': 'warn',
    'preserve-caught-error': 'warn',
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
        // Nx 24 omits React and accessibility checks under ESLint 10.
        plugins: {
            'react': fixupPluginRules(react),
            'jsx-a11y': fixupPluginRules(jsxA11y)
        },
        settings: { react: { version: 'detect' } },
        rules: {
            'react/forbid-foreign-prop-types': ['warn', { allowInPropTypes: true }],
            'react/jsx-no-comment-textnodes': 'warn',
            'react/jsx-no-duplicate-props': 'warn',
            'react/jsx-no-target-blank': 'warn',
            'react/jsx-no-undef': 'error',
            'react/jsx-pascal-case': ['warn', { allowAllCaps: true, ignore: [] }],
            'react/jsx-uses-vars': 'warn',
            'react/no-danger-with-children': 'warn',
            'react/no-direct-mutation-state': 'warn',
            'react/no-is-mounted': 'warn',
            'react/no-typos': 'error',
            'react/require-render-return': 'error',
            'react/jsx-no-useless-fragment': 'warn',
            'jsx-a11y/accessible-emoji': 'warn',
            'jsx-a11y/alt-text': 'warn',
            'jsx-a11y/anchor-has-content': 'warn',
            'jsx-a11y/anchor-is-valid': ['warn', { aspects: ['noHref', 'invalidHref'] }],
            'jsx-a11y/aria-activedescendant-has-tabindex': 'warn',
            'jsx-a11y/aria-props': 'warn',
            'jsx-a11y/aria-proptypes': 'warn',
            'jsx-a11y/aria-role': 'warn',
            'jsx-a11y/aria-unsupported-elements': 'warn',
            'jsx-a11y/heading-has-content': 'warn',
            'jsx-a11y/iframe-has-title': 'warn',
            'jsx-a11y/img-redundant-alt': 'warn',
            'jsx-a11y/no-access-key': 'warn',
            'jsx-a11y/no-distracting-elements': 'warn',
            'jsx-a11y/no-redundant-roles': 'warn',
            'jsx-a11y/role-has-required-aria-props': 'warn',
            'jsx-a11y/role-supports-aria-props': 'warn',
            'jsx-a11y/scope': 'warn',
            ...reactHooks.configs.recommended.rules,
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
