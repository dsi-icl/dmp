/** @jest-environment jsdom */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import type { IStudy } from '@itmat-broker/itmat-types';
import { trpc } from '../../../../utils/trpc';
import { UploadFileComponent } from './fileTab';

jest.mock('./fileRepo.module.css', () => ({}));
jest.mock('../../../../utils/tools', () => ({}));
jest.mock('../../../reusable/loadSpinner', () => () => null);
jest.mock('@nivo/bar', () => ({}));
jest.mock('@nivo/line', () => ({}));
jest.mock('../../../../utils/trpc', () => ({
    trpc: {
        useUtils: () => ({}),
        data: { getStudyFields: { useQuery: jest.fn() } },
        domain: { getCurrentDomain: { useQuery: jest.fn(() => ({ isSuccess: true })) } }
    }
}));

test('only requests upload metadata on open and lets the user retry a failed dictionary', () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const container = document.createElement('div');
    const root = createRoot(container);
    const fields = jest.mocked(trpc.data.getStudyFields.useQuery);
    const retry = jest.fn();
    fields.mockReturnValue({ isError: true, refetch: retry } as unknown as ReturnType<typeof fields>);
    try {
        const study = { id: 'study', currentDataVersion: 0, dataVersions: [{ id: 'published' }, { id: 'later' }] } as IStudy;
        act(() => root.render(<UploadFileComponent study={study}
            disabled={false} setProgress={jest.fn()} setIsUploading={jest.fn()} />));
        expect(fields).not.toHaveBeenCalled();
        expect(trpc.domain.getCurrentDomain.useQuery).not.toHaveBeenCalled();
        act(() => container.querySelector('button')?.click());
        expect(fields).toHaveBeenCalledWith({ studyId: 'study', versionId: ['published', null] });
        expect(trpc.domain.getCurrentDomain.useQuery).toHaveBeenCalled();
        expect(document.body.textContent).toContain('Could not load upload options');
        const button = Array.from(document.body.querySelectorAll('button')).find(el => el.textContent === 'Retry');
        act(() => button?.click());
        expect(retry).toHaveBeenCalledTimes(1);
    } finally {
        act(() => root.unmount());
    }
});
