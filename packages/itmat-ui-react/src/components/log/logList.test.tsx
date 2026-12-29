/** @jest-environment jsdom */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { trpc } from '../../utils/trpc';
import { LogSection } from './logList';

jest.mock('./logList.module.css', () => ({}));
jest.mock('../reusable/loadSpinner', () => () => <span>Loading</span>);
jest.mock('@nivo/calendar', () => ({}));
jest.mock('antd', () => ({
    Button: 'button',
    List: Object.assign(({ header, children }) => <div>{header}{children}</div>, { Item: 'div' }),
    Table: ({ dataSource }) => <div>{dataSource[0]?.event}</div>
}));
jest.mock('../../utils/trpc', () => ({
    trpc: {
        log: {
            getLogs: { useQuery: () => ({ data: [{ event: 'recent event' }] }) },
            getLogsSummary: { useQuery: jest.fn() }
        },
        user: { getUsers: { useQuery: () => ({ data: [] }) } },
        config: { getConfig: { useQuery: () => ({ data: { properties: {} } }) } }
    }
}));

test('recent logs remain available while optional statistics load or fail', () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const container = document.createElement('div');
    const root = createRoot(container);
    const summary = jest.mocked(trpc.log.getLogsSummary.useQuery);
    const retry = jest.fn();
    try {
        act(() => root.render(<LogSection />));
        expect(container.textContent).toContain('recent event');
        expect(summary).not.toHaveBeenCalled();
        summary.mockReturnValue({ isLoading: true } as ReturnType<typeof summary>);
        act(() => container.querySelector('button')?.click());
        expect(container.textContent).toContain('Loading');
        expect(container.textContent).toContain('recent event');
        summary.mockReturnValue({ isError: true, refetch: retry } as unknown as ReturnType<typeof summary>);
        act(() => root.render(<LogSection />));
        expect(container.textContent).toContain('recent event');
        act(() => container.querySelector<HTMLButtonElement>('[role="alert"] button')?.click());
        expect(retry).toHaveBeenCalledTimes(1);
    } finally {
        act(() => root.unmount());
    }
});
