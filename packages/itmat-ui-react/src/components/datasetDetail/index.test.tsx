/** @jest-environment node */
import { renderToStaticMarkup } from 'react-dom/server';
import { Route, Routes, StaticRouter } from 'react-router-dom';
import { enumUserTypes } from '@itmat-broker/itmat-types';
import { trpc } from '../../utils/trpc';
import { DatasetDetailPage } from './index';

jest.mock('./projectPage.module.css', () => ({}));
jest.mock('../reusable/loadSpinner', () => () => null);
jest.mock('./tabContent', () => ({ DashboardTabContent: () => null, AdminTabContent: () => null }));
jest.mock('./tabContent/files/fileTab', () => ({ FileRepositoryTabContent: () => null }));
jest.mock('./tabContent/config/configTab', () => ({ ConfigTabContent: () => null }));
jest.mock('../../utils/trpc', () => ({
    trpc: {
        study: { getStudies: { useQuery: () => ({ data: [{ name: 'Test study' }] }) } },
        user: { whoAmI: { useQuery: jest.fn() } }
    }
}));

test.each([
    { type: enumUserTypes.ADMIN, tabs: ['config', 'dashboard', 'files', 'admin'] },
    { type: enumUserTypes.STANDARD, tabs: ['files'] }
])('keeps $type tab links at the dataset root when viewing files', ({ type, tabs }) => {
    const whoAmI = jest.mocked(trpc.user.whoAmI.useQuery);
    whoAmI.mockReturnValue({ data: { type } } as ReturnType<typeof whoAmI>);
    const dataset = '/portal/datasets/study-42';
    const html = renderToStaticMarkup(
        <StaticRouter basename='/portal' location={`${dataset}/files`}>
            <Routes>
                <Route path='/datasets/:studyId/*' element={<DatasetDetailPage />} />
            </Routes>
        </StaticRouter>
    );
    const links = Array.from(html.matchAll(/href="([^"]+)"/g), match => match[1]);
    expect(links).toEqual(tabs.map(tab => `${dataset}/${tab}`));
});
