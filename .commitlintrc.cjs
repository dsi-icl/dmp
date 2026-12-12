module.exports = {
    extends: [
        '@commitlint/config-conventional',
        '@commitlint/config-nx-scopes'
    ],
    rules: {
        'scope-enum': async (ctx) => {
            const { default: nxScopes } = await import('@commitlint/config-nx-scopes');
            const projectFilter = ({ name }) =>
                !name.includes('e2e');
            const projectNames = new Set();
            nxScopes.utils.getProjects(ctx, projectFilter)
                .forEach(element => {
                    projectNames.add(element);
                    projectNames.add(element.replaceAll('itmat-', ''));
                });
            return [
                2,
                'always',
                [
                    ...projectNames
                ]
            ];
        },
        'subject-case': [
            2,
            'always',
            [
                'sentence-case'
            ]
        ]
    }
};
