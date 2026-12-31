/* eslint-disable */
export default {
    displayName: 'itmat-interface',
    preset: '../../jest.preset.cjs',
    transform: {
        '^.+\\.js$': '@swc/jest',
        '^.+\\.ts$': ['ts-jest', {
            tsconfig: '<rootDir>/tsconfig.spec.json',
        }]
    },
    moduleFileExtensions: ['ts', 'js', 'html'],
    coverageDirectory: '../../coverage/packages/itmat-interface',
    testEnvironment: "<rootDir>/../../test/fixtures/_minioJestEnv",
    setupFilesAfterEnv: ["<rootDir>/test/setupTests.ts"]
};
