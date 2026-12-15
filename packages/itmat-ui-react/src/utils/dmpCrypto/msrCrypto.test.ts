/** @jest-environment jsdom */

function scriptUrl(stack: string) {
    const original = Error.prepareStackTrace;
    try {
        Error.prepareStackTrace = () => stack;
        let url: string | null = null;
        jest.isolateModules(() => {
            url = jest.requireActual<typeof import('./msrCrypto')>('./msrCrypto').default.url;
        });
        return url;
    } finally {
        Error.prepareStackTrace = original;
    }
}

test('preserves the first script URL without its stack coordinates', () => {
    expect(scriptUrl('Error\n    at init (https://example.test/a/b/main.min.js:4:1)\n    at http://localhost:4200/other.js:1:2'))
        .toBe('https://example.test/a/b/main.min.js');
});

test('skips non-script frames and handles file URLs', () => {
    expect(scriptUrl('init@https://example.test/assets/\r\nload@file:///tmp/app.js:6:1')).toBe('file:///tmp/app.js');
});

test('returns null for a deep path without a script filename', () => {
    expect(scriptUrl('init@https://example.test/' + 'assets/'.repeat(128) + 'index.html:4:1')).toBeNull();
});
