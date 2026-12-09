/** @jest-environment node */
import { renderToStaticMarkup } from 'react-dom/server';
import { HelmetProvider } from 'react-helmet-async';
import type { PropsWithChildren } from 'react';
import { enumConfigType } from '@itmat-broker/itmat-types';
import { App } from './App';
import { trpc } from './utils/trpc';

jest.mock('./Fence', () => ({ __esModule: true, default: () => null }));
jest.mock('./Providers', () => ({ __esModule: true, default: ({ children }: PropsWithChildren) => children }));
jest.mock('./utils/trpc', () => ({
    trpc: { config: { getConfig: { useQuery: jest.fn() } } }
}));

const useConfig = jest.mocked(trpc.config.getConfig.useQuery);
type QueryResult = ReturnType<typeof useConfig>;

function renderIcon(properties: { logoLink?: string | null }) {
    const context = {};
    useConfig.mockReturnValue({ data: { properties } } as QueryResult);
    renderToStaticMarkup(<HelmetProvider context={context}><App /></HelmetProvider>);
    return (context as { helmet: { link: { toString: () => string } } }).helmet.link.toString();
}

test('uses the configured system logo as the tab icon', () => {
    const href = 'https://example.test/portal.png';
    expect(renderIcon({ logoLink: href })).toContain(`href="${href}"`);
    expect(useConfig).toHaveBeenCalledWith({ configType: enumConfigType.SYSTEMCONFIG, key: null, useDefault: true });
});

test.each([{}, { logoLink: null }, { logoLink: '' }, { logoLink: ' ' }])('uses a transparent tab icon for %j', properties => {
    expect(renderIcon(properties)).toContain('href="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"');
});
