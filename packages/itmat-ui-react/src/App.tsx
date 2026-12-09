import { FunctionComponent } from 'react';
import { Helmet } from 'react-helmet-async';
import { enumConfigType, ISystemConfig } from '@itmat-broker/itmat-types';
import Providers from './Providers';
import Fence from './Fence';
import { trpc } from './utils/trpc';

const blankIcon = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';

const PageHead: FunctionComponent = () => {
    const { data } = trpc.config.getConfig.useQuery({
        configType: enumConfigType.SYSTEMCONFIG,
        key: null,
        useDefault: true
    });
    const logoLink = (data?.properties as ISystemConfig | undefined)?.logoLink?.trim();

    return <Helmet>
        <title>{process.env.REACT_APP_NAME ?? 'Data Management Portal'}</title>
        <link rel="icon" href={logoLink || blankIcon} />
    </Helmet>;
};

export const App: FunctionComponent = () => {
    return <Providers>
        <PageHead />
        <Fence />
    </Providers>;
};

export default App;
